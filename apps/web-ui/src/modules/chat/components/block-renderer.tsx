import { HelpCircle } from 'lucide-react';
import { progressLabel, type AssessmentProgress, type RenderableBlock } from '../schemas/blocks';
import { ChatMarkdown } from './chat-markdown';
import type { SendFn } from './activity-controls';
import { ContactForm } from './contact-form';
import { ContactInvite } from './contact-invite';
import { MajorChoices } from './major-choices';
import { OccupationCard } from './occupation-card';
import { OccupationList } from './occupation-list';
import { PersonalityCard } from './personality-card';
import { ProfileConfirmation } from './profile-confirmation';
import { ProfileReview } from './profile-review';
import { ProfileForm } from './profile-form';

/**
 * Hiển thị một block trong transcript. Block hiện có chỉ đọc: thao tác học sinh nằm ở ActivityControls,
 * để chỉ có một nơi duy nhất gửi action với revision hiện hành.
 * `send` (SendFn của chat-shell) là tùy chọn, dành cho block tương tác (hồ sơ/liên hệ) đăng interaction
 * không gắn activity; block cũ không dùng nó.
 * Text block là markdown, render qua ChatMarkdown (FR-UI-01): không dùng dangerouslySetInnerHTML.
 */
export function BlockRenderer({ block, send }: { block: RenderableBlock; send?: SendFn }) {
  if (block.kind === 'unsupported') return <IncompatibleNote />;

  const b = block.block;
  switch (b.type) {
    case 'text':
    case 'markdown':
      return <ChatMarkdown source={b.content} />;

    case 'assessment_question':
      return (
        <div className="rounded-2xl border border-border bg-card p-4 shadow-sm dark:border-white/10 dark:bg-edge/40">
          <p className="break-words font-semibold leading-snug">{b.title}</p>
          <ProgressBar
            progress={b.progress}
            type={b.schema_version === 3 ? 'personality_deep_dive' : undefined}
          />
        </div>
      );

    case 'assessment_clarification':
      return (
        <div className="flex items-start gap-3 rounded-2xl border border-primary/20 bg-primary-subtle p-4">
          <HelpCircle className="mt-0.5 h-5 w-5 shrink-0 text-primary" aria-hidden="true" />
          <p className="break-words font-medium leading-snug">{b.title}</p>
        </div>
      );

    case 'personality_card':
      return <PersonalityCard data={b.data} />;

    case 'profile_confirmation':
      return <ProfileConfirmation block={b} send={send} />;

    case 'profile_review':
      return <ProfileReview block={b} send={send} />;

    case 'profile_form':
      return <ProfileForm block={b} send={send} />;

    case 'contact_invite':
      return <ContactInvite block={b} send={send} />;

    case 'contact_form':
      return <ContactForm block={b} send={send} />;

    case 'major_choices':
      return <MajorChoices block={b} send={send} />;

    case 'occupation_list':
      return <OccupationList block={b} send={send} />;

    case 'occupation_card':
      return <OccupationCard block={b} send={send} />;
  }
}

function IncompatibleNote() {
  return (
    <div
      role="note"
      className="rounded-xl border border-dashed border-border p-3 text-sm text-muted-foreground"
    >
      Nội dung này cần phiên bản mới hơn để hiển thị.
    </div>
  );
}

/** Thanh tiến độ: tổng chưa chốt (adaptive) thì so với `max_total` để không vượt 100%. */
function ProgressBar({ progress, type }: { progress: AssessmentProgress; type?: string }) {
  const denominator = progress.total ?? progress.max_total ?? null;
  const percent = denominator
    ? Math.min(100, Math.round((progress.completed / denominator) * 100))
    : null;

  return (
    <div className="mt-3 flex items-center gap-3">
      {percent !== null && (
        <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted" aria-hidden="true">
          <div
            className="h-full rounded-full bg-primary transition-[width] duration-500 ease-out"
            style={{ width: `${percent}%` }}
          />
        </div>
      )}
      <p className="shrink-0 text-xs font-medium tabular-nums text-muted-foreground">
        {progressLabel(progress, type)}
      </p>
    </div>
  );
}
