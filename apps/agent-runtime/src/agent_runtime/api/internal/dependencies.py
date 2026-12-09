"""Explicit capabilities and bounded raw ASGI authentication before dispatch."""
from __future__ import annotations

import base64
import functools
import logging
import re
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import TYPE_CHECKING
from uuid import UUID, uuid4

from sqlalchemy.exc import DisconnectionError, InterfaceError, OperationalError, TimeoutError
from starlette.requests import Request

from agent_runtime.evaluations.services.validator import ExperienceValidator
from agent_runtime.infrastructure.auth.caller import RawRequestContext
from agent_runtime.infrastructure.auth.verifier import CallerVerifier, ServiceVerifier
from agent_runtime.infrastructure.db.session import RuntimeUnitOfWork, build_engine
from agent_runtime.infrastructure.db.trace import DatabaseTraceSink
from agent_runtime.infrastructure.diagnostics import log_unexpected
from agent_runtime.infrastructure.http.strict_json import read_strict_json
from agent_runtime.infrastructure.http.trace import request_trace_context
from agent_runtime.infrastructure.product.delivery import CompositeReleaseSource, HttpProductReleaseSource
from agent_runtime.infrastructure.product.local_files import LocalReleaseSource
from agent_runtime.infrastructure.product.profile import HttpProfilePorts
from agent_runtime.infrastructure.product.releases import ProductUnavailable
from agent_runtime.sessions.errors import RuntimeSessionError
from agent_runtime.sessions.schemas.common import RuntimePolicy
from agent_runtime.sessions.services.activity import ActivityPersistence
from agent_runtime.sessions.services.completion import EngineCompletionPort
from agent_runtime.sessions.services.conversations import ConversationService
from agent_runtime.sessions.services.history import HistoryCursorCodec, HistoryService
from agent_runtime.sessions.services.lifecycle import LifecycleService
from agent_runtime.sessions.services.responses import ResponseService
from agent_runtime.sessions.services.results import ResultReadService
from agent_runtime.sessions.services.turn_handlers import PinnedAssessmentEngine, TurnHandler
from agent_runtime.sessions.services.turn_store import TurnStore
from agent_runtime.sessions.services.turns import TurnService

from .envelopes import failure

if TYPE_CHECKING:
    from agent_runtime.config.settings import Settings
    from agent_runtime.evaluations.services.publish_gate import PublishGateService

logger = logging.getLogger(__name__)
PREFIX = "/api/v1/internal"
SERVICE_ROUTES: dict[tuple[str, str], str] = {
    ("POST", PREFIX + "/knowledge/retrieval"): "knowledge.retrieval",
    ("POST", PREFIX + "/agent-snapshots:validate"): "agent.validate",
    ("GET", PREFIX + "/workflow/node-types"): "agent.validate",
    ("POST", PREFIX + "/agent-debug-runs:run"): "agent.validate",
    ("POST", PREFIX + "/knowledge/index-runs"): "knowledge.index",
    ("POST", PREFIX + "/experience-validations:run"): "experience.validate",
    ("POST", PREFIX + "/experience-evaluations:run"): "experience.evaluate",
    ("POST", PREFIX + "/experience-reports:verify"): "experience.verify",
}


class SystemClock:
    def now(self):
        return datetime.now(UTC)


@dataclass(repr=False)
class RuntimeContainer:
    policy: RuntimePolicy | None
    verifier: CallerVerifier | None = None
    service_verifier: ServiceVerifier | None = None
    conversations: ConversationService | None = None
    history: HistoryService | None = None
    lifecycle: LifecycleService | None = None
    results: ResultReadService | None = None
    turns: TurnService | None = None
    responses: ResponseService | None = None
    product_ready: bool = False
    engine: object | None = None
    knowledge: object | None = None
    agent_validation: object | None = None
    debug_runs: object | None = None
    knowledge_indexer: object | None = None
    knowledge_indexer_engine: object | None = None
    evaluations: PublishGateService | None = None


def _decode_key(value):
    if not isinstance(value, str):
        raise ValueError
    key = base64.b64decode(value, validate=True)
    if len(key) < 32 or base64.b64encode(key).decode("ascii") != value:
        raise ValueError
    return key


def _build_service_verifier(settings: Settings, student_keys: dict[str, bytes]) -> ServiceVerifier | None:
    """A bad Studio keyring disables only the Studio path; student traffic must keep working."""
    if not settings.RUNTIME_STUDIO_KEYRING:
        return None
    try:
        raw = read_strict_json(settings.RUNTIME_STUDIO_KEYRING.get_secret_value().encode("utf-8"))
        keys = {kid: _decode_key(value) for kid, value in raw.items()}
        if set(keys.values()) & set(student_keys.values()):
            logger.error("Studio service path disabled: RUNTIME_STUDIO_KEYRING reuses a student key")
            return None
        return ServiceVerifier(keys, SystemClock())
    except Exception as error:
        log_unexpected(logger, "Studio service path disabled: RUNTIME_STUDIO_KEYRING unreadable", error)
        return None


def _other_runtime_keys(settings: Settings, student_keys: dict[str, bytes]) -> set[bytes]:
    """Every runtime key a delivery key must differ from: student, Studio service and cursor keys."""
    others = set(student_keys.values())
    for secret, is_keyring in ((settings.RUNTIME_STUDIO_KEYRING, True), (settings.RUNTIME_CURSOR_SIGNING_KEY, False)):
        if not secret:
            continue
        try:
            if is_keyring:
                raw = read_strict_json(secret.get_secret_value().encode("utf-8"))
                others |= {_decode_key(value) for value in raw.values()}
            else:
                others.add(_decode_key(secret.get_secret_value()))
        except Exception:  # an unreadable key cannot be compared, so the collision check is incomplete
            logger.error("runtime key unreadable, delivery key collision check skips it: %s",
                         "RUNTIME_STUDIO_KEYRING" if is_keyring else "RUNTIME_CURSOR_SIGNING_KEY")
            continue
    return others


def _choose_release_source(settings: Settings, local, student_keys: dict[str, bytes]):
    """Where the agent and experiences come from: local files, or the signed studio-api delivery.

    A missing/colliding delivery config means no source at all: product never falls back to the files.
    """
    if settings.RUNTIME_AGENT_RELEASE_SOURCE != "product":
        return local
    # Fail closed, but say why: names of settings only, never their values.
    delivery_key, reason = _product_key(settings, student_keys)
    if delivery_key is None:
        logger.error("release source disabled: %s", reason)
        return None
    return HttpProductReleaseSource(settings.RUNTIME_PRODUCT_URL, delivery_key, settings.RUNTIME_PRODUCT_SIGNING_KID)


def _product_key(settings: Settings, student_keys: dict[str, bytes]) -> tuple[bytes | None, str | None]:
    """The runtime -> studio-api signing key, or why there is none (setting names only, never values)."""
    if not (settings.RUNTIME_PRODUCT_URL and settings.RUNTIME_PRODUCT_SIGNING_KEY):
        return None, "RUNTIME_PRODUCT_URL or RUNTIME_PRODUCT_SIGNING_KEY is not set"
    try:
        key = _decode_key(settings.RUNTIME_PRODUCT_SIGNING_KEY.get_secret_value())
    except Exception:
        return None, "RUNTIME_PRODUCT_SIGNING_KEY is not canonical base64 >=32 bytes"
    if key in _other_runtime_keys(settings, student_keys):
        return None, "RUNTIME_PRODUCT_SIGNING_KEY reuses another runtime key"
    return key, None


def _build_profiles(settings: Settings, student_keys: dict[str, bytes]) -> HttpProfilePorts | None:
    """Per-turn Student Profile ports over studio-api; None (every turn gets NullProfilePort) without Product config.

    Independent of the release source: a local-release runtime still reads the profile when Product is configured.
    """
    key, reason = _product_key(settings, student_keys)
    if key is None:
        logger.warning("student profile disabled: %s", reason)
        return None
    return HttpProfilePorts(settings.RUNTIME_PRODUCT_URL, key, settings.RUNTIME_PRODUCT_SIGNING_KID)


def _build_index_runner(settings: Settings):
    """(runner, engine) over the separate kb_indexer database; (None, None) when unset or misconfigured.

    Logs one warning with the reason only (never the URL or an exception message) when indexing is disabled.
    """
    if not settings.RUNTIME_KNOWLEDGE_INDEXER_DATABASE_URL:
        logger.warning("knowledge indexing disabled: RUNTIME_KNOWLEDGE_INDEXER_DATABASE_URL is not set")
        return None, None
    engine = None
    try:
        from sqlalchemy.pool import NullPool

        from agent_runtime.knowledge.index_runner import (
            AUTO_STALE_AFTER_SECONDS,
            KnowledgeIndexRunner,
            build_embeddings,
            fake_embedding_enabled,
        )
        from agent_runtime.knowledge.indexer import IndexerService, drain
        embeddings = build_embeddings(settings, fake_embedding_enabled(settings))
        if not embeddings:
            logger.warning("knowledge indexing disabled: no knowledge embedding model is configured with credentials")
            return None, None
        try:
            engine = build_engine(settings.RUNTIME_KNOWLEDGE_INDEXER_DATABASE_URL.get_secret_value(), NullPool)
        except Exception as error:
            logger.warning("knowledge indexing disabled: indexer database engine build failed (%s)",
                           type(error).__name__)
            return None, None
        service = IndexerService(RuntimeUnitOfWork(engine), embeddings, stale_after_seconds=AUTO_STALE_AFTER_SECONDS)
        batch = settings.RUNTIME_KNOWLEDGE_INDEXER_BATCH_SIZE
        return KnowledgeIndexRunner(lambda: drain(service, batch)), engine
    except Exception as error:
        logger.warning("knowledge indexing disabled: indexer setup failed (%s)", type(error).__name__)
        if engine is not None:
            engine.dispose()
        return None, None


def build_runtime(settings: Settings) -> RuntimeContainer | None:
    """No connection/migration at startup; malformed secrets fail closed, logging which setting (never its value).

    Keyring: JSON object mapping kid to canonical padded standard base64 bytes.
    Cursor: separate canonical padded standard base64 key, both >=32 decoded bytes.
    """
    # Authentication is independent of service configuration and DB readiness.
    try:
        if not settings.RUNTIME_INTERNAL_KEYRING:
            logger.error("runtime disabled: RUNTIME_INTERNAL_KEYRING is not set")
            return None
        raw_keys = read_strict_json(settings.RUNTIME_INTERNAL_KEYRING.get_secret_value().encode("utf-8"))
        keys = {kid: _decode_key(value) for kid, value in raw_keys.items()}
        verifier = CallerVerifier(keys, SystemClock())
    except Exception as error:
        log_unexpected(logger, "runtime disabled: RUNTIME_INTERNAL_KEYRING unreadable", error)
        return None
    service_verifier = _build_service_verifier(settings, keys)
    indexer, indexer_engine = _build_index_runner(settings)
    unavailable = RuntimeContainer(policy=None, verifier=verifier, service_verifier=service_verifier,
                                   knowledge_indexer=indexer, knowledge_indexer_engine=indexer_engine)
    engine = None
    try:
        if not settings.RUNTIME_DATABASE_URL:
            logger.error("runtime unavailable: RUNTIME_DATABASE_URL is not set")
            return unavailable
        policy = RuntimePolicy(environment=settings.RUNTIME_ENVIRONMENT,
            session_ttl_seconds=settings.RUNTIME_SESSION_TTL_SECONDS,
            content_retention_seconds=settings.RUNTIME_CONTENT_RETENTION_SECONDS,
            trace_retention_seconds=settings.RUNTIME_TRACE_RETENTION_SECONDS,
            internal_token_max_age_seconds=settings.RUNTIME_INTERNAL_TOKEN_MAX_AGE_SECONDS)
        codec = None
        if settings.RUNTIME_CURSOR_SIGNING_KEY:
            cursor_key = _decode_key(settings.RUNTIME_CURSOR_SIGNING_KEY.get_secret_value())
            if cursor_key in keys.values():
                logger.error("runtime unavailable: RUNTIME_CURSOR_SIGNING_KEY reuses an internal key")
                raise ValueError
            codec = HistoryCursorCodec(cursor_key)
        engine = build_engine(settings.RUNTIME_DATABASE_URL.get_secret_value())
        uow = RuntimeUnitOfWork(engine)
        trace_sink = DatabaseTraceSink(uow)
        local = LocalReleaseSource(settings.RUNTIME_LOCAL_RELEASES_DIR) if settings.RUNTIME_LOCAL_RELEASES_DIR else None
        release_source = _choose_release_source(settings, local, keys) or ProductUnavailable()
        product = CompositeReleaseSource(agent=release_source, experience=release_source)
        validator = ExperienceValidator()
        profiles = _build_profiles(settings, keys)
        conversations = ConversationService(uow, product, validator, policy=policy, trace_sink=trace_sink,
                                            profiles=profiles.for_turn if profiles else None)
        store = TurnStore(uow, ActivityPersistence(uow, product, validator), conversations)
        handler = TurnHandler(PinnedAssessmentEngine(), completion=EngineCompletionPort())
        # Imported lazily: provider SDKs load only when a runtime with a database is built.
        from agent_runtime.infrastructure.llm.embedding_registry import build_embedding_ports
        from agent_runtime.infrastructure.llm.model_registry import build_model_port
        from agent_runtime.knowledge.retrieval import PgKnowledge
        # Query path: no retries; a failed embed degrades to keyword search. The embedding timeout and the
        # SQL statement timeout run in sequence, so the worst case is their sum, not one shared budget.
        knowledge = PgKnowledge(uow, build_embedding_ports(
            settings, timeout_ms=settings.KNOWLEDGE_RETRIEVAL_TIMEOUT_MS, max_retries=0),
            timeout_ms=settings.KNOWLEDGE_RETRIEVAL_TIMEOUT_MS)
        from agent_runtime.agent.model import UnconfiguredModel
        from agent_runtime.agent.validation import AgentSnapshotValidator
        from agent_runtime.evaluations.services.persona import PersonaRunner
        from agent_runtime.sessions.services.debug_runs import DebugRunService
        # Persona cases never reach a model (a node without a stub fails the case). Knowledge nodes still query the
        # real knowledge base, so a re-index can change a case's outcome (stubbing retrieval is a follow-up), but an
        # unreachable store is a 503 rather than a case that fails for a missing stub.
        personas = PersonaRunner(DebugRunService(models=lambda provider: UnconfiguredModel(), knowledge=knowledge,
                                                 strict_knowledge=True))
        agent_validation = AgentSnapshotValidator(knowledge, product, policy.environment, personas)
        from agent_runtime.evaluations.services.publish_gate import PublishGateService
        evaluations = PublishGateService()
        responses = ResponseService(uow, trace_sink=trace_sink)
        models = functools.cache(build_model_port)
        turns = TurnService(store, handler, models=models, responses=responses,
                            knowledge=knowledge, trace_sink=trace_sink,
                            profiles=profiles.for_turn if profiles else None)
        debug_runs = DebugRunService(models=models, knowledge=knowledge)
        return RuntimeContainer(policy=policy, verifier=verifier, service_verifier=service_verifier,
            conversations=conversations,
            history=HistoryService(uow, codec, trace_sink=trace_sink) if codec else None,
            lifecycle=LifecycleService(uow, trace_sink=trace_sink),
            results=ResultReadService(uow, trace_sink=trace_sink), turns=turns, responses=responses, engine=engine,
            knowledge=knowledge, agent_validation=agent_validation, debug_runs=debug_runs, evaluations=evaluations,
            knowledge_indexer=indexer, knowledge_indexer_engine=indexer_engine,
            product_ready=not isinstance(release_source, ProductUnavailable))
    except Exception as error:  # config or wiring bug: readiness reports down and this line says where it broke
        log_unexpected(logger, "runtime unavailable: building services failed", error)
        if engine is not None:
            engine.dispose()
        return unavailable


def _raw_target(scope):
    try:
        path = scope["raw_path"].decode("ascii")
        query = scope.get("query_string", b"").decode("ascii")
        target = path + ("?" + query if query else "")
        if (not path.startswith(PREFIX + "/") or "?" in path or "#" in target
                or any(ord(char) <= 32 or ord(char) >= 127 for char in target)
                or re.search(r"%(?![0-9A-Fa-f]{2})", target)):
            raise ValueError
        return target
    except (KeyError, UnicodeError, ValueError):
        raise RuntimeSessionError(400, "INVALID_REQUEST") from None


_LARGE_BODY_PATHS = frozenset({PREFIX + "/agent-snapshots:validate", PREFIX + "/agent-debug-runs:run"})
LARGE_BODY_LIMIT = 512 * 1024  # an agent release (~61 KiB in the pilot) grows with nodes and prompts


class InternalBoundary:
    """Buffer at most the configured cap; Content-Length is never trusted."""
    def __init__(self, app, runtime):
        self.app = app
        self.runtime = runtime

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or not (
            scope["path"] == PREFIX or scope["path"].startswith(PREFIX + "/")
        ):
            await self.app(scope, receive, send)
            return
        meta = (str(uuid4()), str(uuid4()), datetime.now(UTC))
        try:
            raw = bytearray()
            policy = self.runtime.policy if self.runtime else None
            limit = LARGE_BODY_LIMIT if scope["path"] in _LARGE_BODY_PATHS else (policy.max_json_bytes if policy else 65536)
            while True:
                message = await receive()
                if message["type"] == "http.disconnect":
                    return
                chunk = message.get("body", b"")
                if len(raw) + len(chunk) > limit:
                    raise RuntimeSessionError(413, "PAYLOAD_TOO_LARGE")
                raw.extend(chunk)
                if not message.get("more_body", False):
                    break
            target = _raw_target(scope)
            runtime = self.runtime
            request = Request(scope)
            def correlation(name: str) -> str:
                value = request.headers.get(name)
                try:
                    return str(UUID(value)) if value else str(uuid4())
                except (ValueError, AttributeError):
                    return str(uuid4())

            meta = (correlation("x-request-id"), correlation("x-trace-id"), datetime.now(UTC))
            for name in ("x-caller-context", "x-internal-caller"):
                if len(request.headers.getlist(name)) > 1:
                    raise RuntimeSessionError(401, "AUTH_CALLER_CONTEXT_INVALID")
            token = request.headers.get("x-caller-context")
            issuer = request.headers.get("x-internal-caller")
            if token is None or issuer is None:
                raise RuntimeSessionError(401, "AUTH_CALLER_CONTEXT_MISSING")
            if (issuer not in ("sda-product-bff", "sda-studio-api") or not token
                    or len(token.encode("utf-8")) > (policy.max_jwt_bytes if policy else 8192)):
                raise RuntimeSessionError(401, "AUTH_CALLER_CONTEXT_INVALID")
            service = issuer == "sda-studio-api"
            verifier = runtime.service_verifier if service and runtime else runtime.verifier if runtime else None
            if verifier is None:
                # No configured trust root: never reveal service readiness to an unverified caller.
                raise RuntimeSessionError(401, "AUTH_CALLER_CONTEXT_INVALID")
            context = RawRequestContext(scope["method"], target, bytes(raw))
            try:
                caller = verifier.verify(token, context) if service else verifier.verify(token, issuer, context)
            except RuntimeSessionError as error:
                if error.status == 401:
                    raise RuntimeSessionError(401, "AUTH_CALLER_CONTEXT_INVALID") from None
                raise
            # Both directions: a service token reaches only its own route, a student token never a service route.
            # Keyed by the decoded path the router dispatches on: a percent-encoded target (``%3A``) must not
            # slip past the service-route checks while still reaching the service route.
            route = (scope["method"], scope["path"])
            route_purpose = SERVICE_ROUTES.get(route)
            if (route_purpose != caller.purpose) if service else route_purpose is not None:
                raise RuntimeSessionError(403, "FORBIDDEN")
            if not service and route in SERVICE_ROUTES:
                # Defence in depth: Studio-only routes never serve a student caller, whatever the route checks.
                raise RuntimeSessionError(403, "FORBIDDEN")
            scope.setdefault("state", {}).update(runtime=runtime, caller=caller, raw_body=bytes(raw), meta=meta)

            replayed = False

            async def replay_body():
                # Body once, then the real channel: streaming responses poll it for http.disconnect.
                nonlocal replayed
                if replayed:
                    return await receive()
                replayed = True
                return {"type": "http.request", "body": bytes(raw), "more_body": False}

            async def no_store(message):
                if message["type"] == "http.response.start":
                    message["headers"] = [(key, value) for key, value in message["headers"]
                        if key.lower() != b"cache-control"] + [(b"cache-control", b"no-store")]
                await send(message)

            with request_trace_context(meta):
                await self.app(scope, replay_body, no_store)
        except RuntimeSessionError as error:
            await failure(error, *meta)(scope, receive, send)
        except (DisconnectionError, InterfaceError, OperationalError, TimeoutError):
            await failure(RuntimeSessionError(503, "SERVICE_UNAVAILABLE", {"kind": "dependency_down"}), *meta)(scope, receive, send)
        except Exception:
            await failure(RuntimeSessionError(500, "INTERNAL_ERROR"), *meta)(scope, receive, send)
