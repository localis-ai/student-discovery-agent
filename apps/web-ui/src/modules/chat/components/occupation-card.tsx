import type { OccupationCardBlock } from '../schemas/blocks';
import type { SendFn } from './activity-controls';
import { ChatMarkdown } from './chat-markdown';
import { BTN_SECONDARY } from './profile-editors';

/** Thẻ một nghề hoặc ngách: nội dung lấy nguyên văn từ catalog, hiển thị như markdown an toàn. */
export function OccupationCard({ block, send }: { block: OccupationCardBlock; send?: SendFn }) {
  const niches = block.niches ?? [];
  return (
    <article className="rounded-2xl border border-border bg-card p-4 shadow-sm dark:border-white/10 dark:bg-edge/40">
      <h3 className="break-words text-base font-semibold">{block.title}</h3>
      {(block.parents?.length ?? 0) > 0 && (
        <p className="text-xs text-muted-foreground">Thuộc: {block.parents!.join(', ')}</p>
      )}
      {block.notice && <p className="mt-1 text-xs font-medium text-destructive">{block.notice}</p>}
      {block.sections.map((section) => (
        <section key={section.key} className="mt-3">
          <h4 className="text-sm font-semibold">{section.label}</h4>
          <ChatMarkdown source={section.markdown} className="text-sm" />
        </section>
      ))}
      {niches.length > 0 && (
        <div className="mt-4">
          <h4 className="mb-2 text-sm font-semibold">Ngách nghề</h4>
          <div className="flex flex-wrap gap-2">
            {niches.map((niche) => (
              <button
                key={niche.niche_id}
                type="button"
                disabled={!send}
                onClick={() =>
                  send?.(
                    {
                      type: 'interaction',
                      action: 'view_occupation',
                      payload: { occupation_id: niche.niche_id, block_id: block.block_id },
                    },
                    `Cho mình xem: ${niche.name}`,
                  )
                }
                className={BTN_SECONDARY}
              >
                {niche.name}
              </button>
            ))}
          </div>
        </div>
      )}
    </article>
  );
}
