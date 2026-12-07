import type { ContentGenerateVisualDraftInput } from '@elcode-org/contracts';
import { fixedBrief } from '../content/brief.rules.js';
import type { CaptionsRepository } from '../content/captions.repository.js';
import type { PostContext } from '../context/context-builder.service.js';
import type { BriefRevisionRow } from '../db/schema/posts.js';
import type { GenerateVisualBody } from './designs.schemas.js';

type Caption = NonNullable<Awaited<ReturnType<CaptionsRepository['currentCaption']>>>;

export function visualDraftInput(
  postId: string,
  brief: BriefRevisionRow,
  caption: Caption,
  { snapshot }: PostContext,
  body: GenerateVisualBody,
) {
  const message = snapshot.fields['s4.key_messages']?.[0];
  const pillar =
    snapshot.fields['s7.pillars']?.find(({ id }) => id === brief.pillarId) ??
    snapshot.fields['s7.pillars']?.[0];
  const factIds = new Set(caption.factIds);
  const facts = snapshot.fact_ledger.filter(({ fact_id }) => factIds.has(fact_id));
  const claims = facts.flatMap(({ fact_id, statement }) =>
    caption.text.includes(statement) ? [{ fact_id, text_span: statement }] : [],
  );

  // The contract requires three angles even for a manually written caption.
  const angles = [
    {
      id: 'message',
      name: 'Central message',
      hook_style: 'direct',
      emotional_lever: 'clarity',
      approach: 'Illustrate the central message of the approved caption.',
    },
    {
      id: 'audience',
      name: 'Audience perspective',
      hook_style: 'story',
      emotional_lever: 'connection',
      approach: 'Show the situation the caption addresses from the audience perspective.',
    },
    {
      id: 'action',
      name: 'Next step',
      hook_style: 'question',
      emotional_lever: 'curiosity',
      approach: 'Support the next step the caption asks the reader to take.',
    },
  ] as const;
  const withConstraints = (angle: (typeof angles)[number]) => ({
    ...angle,
    allowed_fact_ids: facts.map(({ fact_id }) => fact_id),
    must_avoid: snapshot.fields['p.constraints.legal']?.forbidden_claims ?? [],
  });
  return {
    approved_caption: { post_id: postId, caption: caption.text, claims_used: claims },
    brief: {
      pillar_id: brief.pillarId ?? pillar?.id ?? 'unselected',
      pillar_reason: 'The post uses the editorial context of its pinned brief.',
      segment_id: brief.segmentId ?? snapshot.fields['s3.segments']?.[0]?.id ?? 'unselected',
      objective_id: brief.objectiveId ?? snapshot.fields['s4.objectives']?.[0]?.id ?? 'unselected',
      message_id: message?.id ?? 'approved_caption',
      cta_id: brief.ctaId,
      central_message: message?.message ?? caption.text,
      angles: [withConstraints(angles[0]), withConstraints(angles[1]), withConstraints(angles[2])],
      avoid_repeating: snapshot.recent_posts.map(({ first_line }) => first_line).filter(Boolean),
      warnings: [],
      needs_input: [],
    },
    campaign_id: brief.campaignId,
    template_preference: body.template_preference ?? null,
    background_mode: body.background_mode,
    selected_asset_ids: body.selected_asset_ids,
    language: fixedBrief.language,
    snapshot,
  } satisfies Omit<ContentGenerateVisualDraftInput, 'snapshot'> & {
    snapshot: PostContext['snapshot'];
  };
}
