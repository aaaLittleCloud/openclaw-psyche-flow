/**
 * PsycheFlow bridge — relational state, as a DESIGN PRIOR borrowed from human research.
 *
 * SCIENTIFIC BOUNDARY (read this first). Every source below studies HUMANS. None
 * studies an AI's feelings or an AI's attachment. The structures and directions
 * here are design choices informed by those findings, NOT evidence that a model
 * has an attachment system, feels social pain, or experiences intimacy. Everything
 * is expressed through the core's existing affect vocabulary; the core never
 * learns that a "relationship" exists.
 *
 * 1. RELATION TYPE — Fiske (1992), Psychological Review 99(4):689-723, the four
 *    elementary forms of sociality (cross-cultural + experimental support):
 *      communal   — members treated as equivalent; needs met without tallying.
 *                   Prototypical for kin and close bonds.
 *      authority  — linear ranking; legitimacy and guidance/protection.
 *      equality   — one-for-one reciprocity and turn-taking.
 *      market     — ratio/proportionality, cost-benefit calculation.
 *    The friendly labels (friend, romantic, ...) are USER VOCABULARY, not a
 *    psychological taxonomy. They only supply a default model, which the caller
 *    may override. NOT a claim that "romantic love is a communal relationship"
 *    in any universal sense — Fiske describes prototypical configurations.
 *
 * 2. ORIENTATION — Brennan, Clark & Shaver (1998), in Simpson & Rholes (eds.),
 *    Attachment Theory and Close Relationships, pp.46-76: two roughly orthogonal
 *    dimensions from factor analysis of 14 measures, 60 subscales, 323 items:
 *      anxiety   — fear of rejection/abandonment, excessive need for approval,
 *                  distress at an unavailable partner.
 *      avoidance — fear of dependence/intimacy, excessive self-reliance,
 *                  reluctance to self-disclose.
 *    Bartholomew & Horowitz (1991), JPSP 61(2):226-244 show attachment styles are
 *    RELATION-SPECIFIC (peer and family representations assessed independently),
 *    which is why orientation is stored PER PARTNER, not as a global trait. The
 *    four categories are prototypes; we keep the two continuous dimensions.
 *    ECR scores are mapped to 0..1 here — a normalization, not a raw ECR score.
 *
 * 3. CLOSENESS / DISCLOSURE — Altman & Taylor (1973), Social Penetration:
 *    relationships develop through RECIPROCAL self-disclosure along breadth and
 *    depth. Collins & Miller (1994), Psychological Bulletin 116(3):457-475
 *    (meta-analysis) find disclosure and liking are mutually reinforcing, not a
 *    single causal arrow. We encode ONLY the mutually-reinforcing update; the
 *    decay constant is pure engineering.
 *
 * 4. SOCIAL SUPPORT — Cohen & Wills (1985), Psychological Bulletin 98(2):310-357.
 *    Two DISTINCT pathways, both modeled:
 *      functional support  -> BUFFERING, a stress x support interaction: it helps
 *                             only when a stressor is present. We implement this
 *                             as a multiplicative keep-factor on THIS TURN'S
 *                             negative affect pulses. With no negative pulses it
 *                             does nothing — that is the interaction, not a bug.
 *      structural support  -> MAIN EFFECT, beneficial regardless of stress. We
 *                             implement it as a small trust impulse independent
 *                             of any stressor.
 *    Conflating the two is the classic misuse of this literature.
 *
 * 5. THREAT REACTIVITY — Eisenberger, Lieberman & Williams (2003), Science
 *    302(5643):290-292 report ACC activation during social exclusion correlated
 *    with self-reported distress (correlational, virtual ball-toss game). We use
 *    only the DIRECTION: exclusion/conflict -> negative affect; amplified by
 *    attachment anxiety (a core claim of attachment theory). No claim that an AI
 *    experiences the distress, or that social pain equals physical injury.
 *
 * 6. EXPRESSION — Gross & John (2003), JPSP 85(2):348-362: habitual suppression
 *    relates to less positive expression and worse interpersonal functioning;
 *    Butler et al. (2003), Emotion 3(1):48-67 show suppression disrupts
 *    conversation between unacquainted pairs. Vrticka et al. (2012), Social
 *    Neuroscience, report avoidance-related differences in down-regulating
 *    social stimuli (small fMRI sample). We use avoidance as an EXPRESSION-layer
 *    suppression weight only. No "suppression is always bad" claim.
 *
 * 7. INCLUSIVE LANGUAGE — Fitzsimons & Kay (2004), PSPB 30(5):547-557 manipulated
 *    pronoun use and found we-words increased perceived closeness; Karan, Rosenthal
 *    & Robbins (2019), JASP, meta-analyze we-talk as correlating with relationship
 *    functioning (mostly cross-sectional, bidirectional). We therefore offer
 *    inclusive framing as an EXPRESSION STYLE for close communal bonds — not as a
 *    causal lever and not as a diagnostic marker.
 *
 *    DELIBERATELY EXCLUDED: Niederhoffer & Pennebaker (2002) found linguistic
 *    style matching UNRELATED to interaction-quality ratings; it is coordination,
 *    not intimacy. We do not mimic the partner's style as a closeness signal.
 *
 * ALL NUMERIC COEFFICIENTS BELOW ARE 🔴 ENGINEERING CALIBRATIONS. The literature
 * anchors structure and direction only; it supplies no parameter values for an
 * artificial conversational state machine.
 */
import { clamp, num, AFFECT_POSITIONS, EMOTION_IDS } from '../core/index.js';
import type { EmotionId } from '../core/index.js';

/** Fiske's four elementary forms — the structural type, not a folk label. */
export type RelationalModel = 'communal' | 'authority' | 'equality' | 'market';

/** Events a partner can deliver. Each maps to ONE documented pathway above. */
export type RelationalEventType =
  | 'support'     // functional support  -> buffering interaction (#4)
  | 'presence'    // structural support  -> main effect (#4)
  | 'conflict'    // threat -> negative affect, anxiety gain (#5)
  | 'rejection'   // stronger threat -> negative affect, anxiety gain (#5)
  | 'disclosure'  // reciprocal disclosure -> closeness growth (#3)
  | 'affection';  // closeness cue -> positive affect + closeness (#1,#3)

/** The two ECR dimensions, normalized to 0..1 (not raw questionnaire scores). */
export interface AttachmentOrientation {
  /** Fear of rejection/abandonment; amplifies threat pulses. */
  anxiety: number;
  /** Fear of dependence/intimacy; drives expression-layer suppression. */
  avoidance: number;
}

/**
 * One partner-specific relational state. Kept in BridgeRuntimeState, so the
 * scientific core has no notion of a person, history or relationship.
 */
export interface RelationalState {
  partnerId: string;
  /** User-facing label (friend / romantic / ...). Free text, bounded below. */
  label: string;
  model: RelationalModel;
  orientation: AttachmentOrientation;
  /** Social-penetration depth, 0..1. Only reciprocal disclosure moves it up. */
  closeness: number;
  interactions: number;
  createdAt: number;
  lastContactAt: number;
}

/** The partner currently in conversation, resolved by the host or by a tool call. */
export interface RelationalExpression {
  partnerId: string;
  label: string;
  model: RelationalModel;
  closeness: number;
  /** Disclosure band derived from closeness x (1 - avoidance). */
  disclosure: 'surface' | 'personal' | 'intimate';
  /** Expression-layer suppression weight, 0..1. Never enters core state. */
  suppression: number;
  /** Inclusive "we/us" framing for close communal bonds. Style, not diagnosis. */
  inclusive: boolean;
  /** Fiske-model-derived interaction style. */
  style: 'warm' | 'reciprocal' | 'deferential' | 'transactional';
}

/* ---------------------------------------------------------- tunables (🔴 all engineering) */

/** Max fraction of a turn's negative pulses buffered by functional support. 🔴 */
export const SUPPORT_BUFFER_MAX = 0.6;
/** Trust impulse from structural support (presence), independent of stress. 🔴 */
export const PRESENCE_TRUST_PULSE = 0.06;
/** Negative-affect impulse from a conflict event before orientation gain. 🔴 */
export const CONFLICT_IMPULSE = 0.3;
/** Negative-affect impulse from a rejection event before orientation gain. 🔴 */
export const REJECTION_IMPULSE = 0.45;
/** Extra threat reactivity at full attachment anxiety (multiplier gain). 🔴 */
export const ANXIETY_THREAT_GAIN = 0.8;
/** Closeness gained per reciprocal disclosure event. 🔴 */
export const DISCLOSURE_CLOSENESS_GAIN = 0.12;
/** Closeness gained per affection event. 🔴 */
export const AFFECTION_CLOSENESS_GAIN = 0.15;
/** Closeness lost per conflict / rejection event. 🔴 */
export const CONFLICT_CLOSENESS_COST = 0.1;
/** Avoidance's discount on the disclosure band, 0..1. 🔴 */
export const AVOIDANCE_DISCLOSURE_DISCOUNT = 0.75;
/** Inclusive language threshold on the effective closeness score. 🔴 */
export const INCLUSIVE_CLOSENESS = 0.6;
/** Disclosure band cutoffs on the effective closeness score. 🔴 */
export const DISCLOSURE_PERSONAL = 0.35;
export const DISCLOSURE_INTIMATE = 0.7;
/** Maximum number of distinct partners persisted. 🔴 I/O bound. */
export const MAX_PARTNERS = 64;
/** Maximum label length. 🔴 I/O bound. */
export const MAX_LABEL_CHARS = 40;

/** Friendly label -> default Fiske model. Overridable by the caller. */
const LABEL_MODEL: Readonly<Record<string, RelationalModel>> = Object.freeze({
  romantic: 'communal',
  love: 'communal',
  partner: 'communal',
  family: 'communal',
  kin: 'communal',
  friend: 'equality',
  buddy: 'equality',
  colleague: 'equality',
  coworker: 'equality',
  acquaintance: 'market',
  stranger: 'market',
  client: 'market',
  customer: 'market',
  boss: 'authority',
  teacher: 'authority',
  mentor: 'authority',
});

const MODELS: readonly RelationalModel[] = ['communal', 'authority', 'equality', 'market'];
const EVENTS: readonly RelationalEventType[] = [
  'support', 'presence', 'conflict', 'rejection', 'disclosure', 'affection',
];

export function isRelationalModel(v: unknown): v is RelationalModel {
  return typeof v === 'string' && (MODELS as readonly string[]).includes(v);
}

export function isRelationalEvent(v: unknown): v is RelationalEventType {
  return typeof v === 'string' && (EVENTS as readonly string[]).includes(v);
}

/** Default Fiske model for a friendly label; unknown labels default to equality. */
export function modelForLabel(label: unknown): RelationalModel {
  const key = typeof label === 'string' ? label.trim().toLowerCase() : '';
  return LABEL_MODEL[key] ?? 'equality';
}

/* ---------------------------------------------------------- sanitization */

function cleanKey(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const key = raw.trim().slice(0, 80);
  if (!key || key === '__proto__' || key === 'constructor' || key === 'prototype') return '';
  return key;
}

/** Total sanitizer: never throws, never trusts a stored record. */
export function sanitizeRelationalState(raw: unknown, now = Date.now()): RelationalState | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const partnerId = sanitizePartnerId(r.partnerId ?? r.id);
  if (!partnerId) return null;
  const label = typeof r.label === 'string' ? r.label.trim().slice(0, MAX_LABEL_CHARS) : '';
  const model = isRelationalModel(r.model) ? r.model : modelForLabel(label);
  const att = (r.orientation && typeof r.orientation === 'object' && !Array.isArray(r.orientation))
    ? r.orientation as Record<string, unknown> : {};
  const createdAt = clamp(num(r.createdAt, now, 0, 1e15), 0, 1e15);
  return {
    partnerId,
    label: label || partnerId,
    model,
    orientation: {
      anxiety: clamp(num(att.anxiety, 0, 0, 1), 0, 1),
      avoidance: clamp(num(att.avoidance, 0, 0, 1), 0, 1),
    },
    closeness: clamp(num(r.closeness, 0, 0, 1), 0, 1),
    interactions: Math.floor(clamp(num(r.interactions, 0, 0, 1e6), 0, 1e6)),
    createdAt,
    lastContactAt: clamp(num(r.lastContactAt, createdAt, 0, 1e15), 0, 1e15),
  };
}

/** Sanitize a persisted partner map into a complete, bounded record. */
export function sanitizeRelations(raw: unknown, now = Date.now()): Record<string, RelationalState> {
  const out: Record<string, RelationalState> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [, value] of Object.entries(raw as Record<string, unknown>)) {
    if (Object.keys(out).length >= MAX_PARTNERS) break;
    const state = sanitizeRelationalState(value, now);
    if (state) out[state.partnerId] = state;
  }
  return out;
}

/** Public partner-id sanitizer (also used by tools). */
export function sanitizePartnerId(raw: unknown): string {
  return cleanKey(raw);
}

/**
 * Create or update one partner. Only supplied fields change; unsupplied fields
 * are preserved. Returns a NEW map; the input is never mutated.
 */
export function upsertRelation(
  relations: Readonly<Record<string, RelationalState>>,
  patch: Omit<Partial<RelationalState>, 'orientation'> & {
    partnerId: string;
    orientation?: Partial<AttachmentOrientation>;
  },
  now = Date.now(),
): Record<string, RelationalState> {
  const partnerId = sanitizePartnerId(patch.partnerId);
  if (!partnerId) return { ...relations };
  const prev = relations[partnerId];
  const base: RelationalState = prev ? { ...prev, orientation: { ...prev.orientation } } : {
    partnerId,
    label: '',
    model: 'equality',
    orientation: { anxiety: 0, avoidance: 0 },
    closeness: 0,
    interactions: 0,
    createdAt: now,
    lastContactAt: now,
  };
  const label = patch.label !== undefined && typeof patch.label === 'string'
    ? patch.label.trim().slice(0, MAX_LABEL_CHARS) || base.label
    : base.label;
  const model = patch.model !== undefined && isRelationalModel(patch.model) ? patch.model
    : (prev ? base.model : modelForLabel(label));
  const next: RelationalState = {
    ...base,
    label,
    model,
    orientation: {
      anxiety: patch.orientation?.anxiety !== undefined
        ? clamp(num(patch.orientation.anxiety, base.orientation.anxiety, 0, 1), 0, 1)
        : base.orientation.anxiety,
      avoidance: patch.orientation?.avoidance !== undefined
        ? clamp(num(patch.orientation.avoidance, base.orientation.avoidance, 0, 1), 0, 1)
        : base.orientation.avoidance,
    },
    closeness: patch.closeness !== undefined
      ? clamp(num(patch.closeness, base.closeness, 0, 1), 0, 1) : base.closeness,
    interactions: patch.interactions !== undefined
      ? Math.floor(clamp(num(patch.interactions, base.interactions, 0, 1e6), 0, 1e6)) : base.interactions,
    createdAt: base.createdAt,
    lastContactAt: patch.lastContactAt !== undefined
      ? clamp(num(patch.lastContactAt, now, 0, 1e15), 0, 1e15) : base.lastContactAt,
  };
  const out = { ...relations };
  out[partnerId] = next;
  return out;
}

/* ---------------------------------------------------------- expression mapping */

const STYLE: Readonly<Record<RelationalModel, RelationalExpression['style']>> = Object.freeze({
  communal: 'warm',
  authority: 'deferential',
  equality: 'reciprocal',
  market: 'transactional',
});

/**
 * Effective closeness for disclosure: reciprocal depth discounted by avoidance.
 * The avoidance discount follows the ECR definition (reluctance to self-disclose);
 * the numbers are engineering. This is an EXPRESSION read-out only.
 */
export function effectiveCloseness(state: RelationalState): number {
  return clamp(state.closeness * (1 - AVOIDANCE_DISCLOSURE_DISCOUNT * state.orientation.avoidance), 0, 1);
}

/** Build the frozen expression snapshot for one active partner. */
export function expressionFor(state: RelationalState | undefined): RelationalExpression | null {
  if (!state) return null;
  const eff = effectiveCloseness(state);
  const disclosure: RelationalExpression['disclosure'] = eff >= DISCLOSURE_INTIMATE
    ? 'intimate' : eff >= DISCLOSURE_PERSONAL ? 'personal' : 'surface';
  return Object.freeze({
    partnerId: state.partnerId,
    label: state.label,
    model: state.model,
    closeness: state.closeness,
    disclosure,
    suppression: clamp(state.orientation.avoidance, 0, 1),
    inclusive: state.model === 'communal' && eff >= INCLUSIVE_CLOSENESS,
    style: STYLE[state.model],
  });
}

/* ---------------------------------------------------------- relational gate */

/**
 * Minimal structural shape the adapter hands to the relational gate. Keeping it
 * independent of PsycheInput avoids a circular import between the contract and
 * this module; the adapter is the only place that knows the wire format.
 */
export interface RelationalOp {
  op: 'define' | 'event' | 'select' | 'remove';
  partnerId: string;
  label?: string;
  model?: RelationalModel;
  anxiety?: number;
  avoidance?: number;
  eventType?: RelationalEventType;
  intensity?: number;
}

export interface RelationalGateResult {
  /** Relational affect impulses, to be merged into the adapter's pending pool. */
  deltas: Partial<Record<EmotionId, number>>;
  /**
   * Multiplicative keep-factor for NEGATIVE affect pulses in this turn.
   * 1 = no buffering. <1 = functional support buffered this turn's stress.
   * Applied to pulses from ALL sources, not only relational ones: that is what
   * makes it a stress x support interaction (Cohen & Wills 1985).
   */
  negativeKeep: number;
  relations: Record<string, RelationalState>;
  activePartnerId: string | null;
  expression: RelationalExpression | null;
}

const add = (d: Partial<Record<EmotionId, number>>, id: EmotionId, value: number): void => {
  if (!Number.isFinite(value) || value === 0) return;
  const next = clamp(num(d[id], 0, -1, 1) + value, -1, 1);
  if (next !== 0) d[id] = next;
};

/** Is this emotion on the unpleasant side of the conventional circumplex? */
function isNegative(id: EmotionId): boolean {
  return AFFECT_POSITIONS[id].valence < 0;
}

/**
 * Apply one turn's relational operations. Pure: inputs and stored map are never
 * mutated. All coefficients are 🔴 engineering; only pathways are literature-
 * anchored. No text is ever classified here — the model reports events explicitly.
 */
export function gateRelations(
  ops: readonly RelationalOp[],
  relations: Readonly<Record<string, RelationalState>>,
  activePartnerId: string | null,
  now = Date.now(),
): RelationalGateResult {
  let next: Record<string, RelationalState> = { ...relations };
  let active = sanitizePartnerId(activePartnerId) || null;
  let keep = 1;
  const deltas: Partial<Record<EmotionId, number>> = {};

  for (const op of ops) {
    const partnerId = sanitizePartnerId(op.partnerId);
    if (!partnerId) continue;
    if (op.op === 'define') {
      next = upsertRelation(next, {
        partnerId,
        label: op.label,
        model: op.model,
        orientation: {
          anxiety: op.anxiety,
          avoidance: op.avoidance,
        },
      }, now);
      active = partnerId;
      continue;
    }
    if (op.op === 'select') {
      if (next[partnerId]) active = partnerId;
      continue;
    }
    if (op.op === 'remove') {
      if (Object.prototype.hasOwnProperty.call(next, partnerId)) {
        const pruned = { ...next };
        delete pruned[partnerId];
        next = pruned;
        if (active === partnerId) active = null;
      }
      continue;
    }

    // EVENT: an unknown partner is created with neutral orientation. The model
    // cannot accidentally write core state through an undeclared partner.
    if (!next[partnerId]) {
      next = upsertRelation(next, { partnerId, label: partnerId }, now);
    }
    const cur = next[partnerId];
    const intensity = clamp(num(op.intensity, 1, 0, 1), 0, 1);
    const anxiety = cur.orientation.anxiety;
    let closeness = cur.closeness;

    switch (op.eventType) {
      case 'support':
        // Functional support: buffering ONLY, no direct mood lift. The keep
        // factor scales this turn's negative pulses in the adapter below.
        keep *= 1 - SUPPORT_BUFFER_MAX * closeness * intensity;
        break;
      case 'presence':
        // Structural support: small trust main effect, independent of stress.
        add(deltas, 'trust', PRESENCE_TRUST_PULSE * intensity);
        break;
      case 'conflict':
      case 'rejection': {
        const base = op.eventType === 'rejection' ? REJECTION_IMPULSE : CONFLICT_IMPULSE;
        const gain = 1 + ANXIETY_THREAT_GAIN * anxiety;
        add(deltas, 'sadness', base * gain * intensity);
        add(deltas, 'fear', base * 0.6 * gain * intensity);
        closeness = clamp(closeness - CONFLICT_CLOSENESS_COST * intensity, 0, 1);
        break;
      }
      case 'disclosure':
        // Reciprocal self-disclosure is the engine of social penetration.
        add(deltas, 'trust', 0.04 * intensity);
        closeness = clamp(closeness + DISCLOSURE_CLOSENESS_GAIN * intensity, 0, 1);
        break;
      case 'affection':
        add(deltas, 'trust', 0.08 * intensity);
        add(deltas, 'joy', 0.05 * intensity);
        closeness = clamp(closeness + AFFECTION_CLOSENESS_GAIN * intensity, 0, 1);
        break;
      default:
        break;
    }

    next = upsertRelation(next, {
      partnerId,
      closeness,
      interactions: cur.interactions + 1,
      lastContactAt: now,
    }, now);
    active = partnerId;
  }

  // Multiple support cues compose as independent survival factors.
  keep = clamp(keep, 0, 1);
  // Normalize relational deltas to the core's per-pulse domain.
  for (const id of EMOTION_IDS) {
    if (deltas[id] !== undefined) deltas[id] = clamp(num(deltas[id], 0, -1, 1), -1, 1);
  }
  return Object.freeze({
    deltas,
    negativeKeep: keep,
    relations: next,
    activePartnerId: active,
    expression: expressionFor(active ? next[active] : undefined),
  });
}

/** Apply the support buffer to a turn's negative deltas (stress x support). */
export function applyNegativeBuffer(
  deltas: Partial<Record<EmotionId, number>>,
  negativeKeep: number,
): Partial<Record<EmotionId, number>> {
  if (negativeKeep >= 1 || Object.keys(deltas).length === 0) return deltas;
  const out: Partial<Record<EmotionId, number>> = {};
  for (const id of Object.keys(deltas) as EmotionId[]) {
    const v = num(deltas[id], 0, -1, 1);
    out[id] = isNegative(id) && v > 0 ? v * negativeKeep : v;
  }
  return out;
}
