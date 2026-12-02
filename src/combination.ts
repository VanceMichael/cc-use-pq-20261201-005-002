import type {
  Actor, Attachment, Asset, CombinationRecord, CombinationSegment, CombinationStatus,
  Change, CommandContext, CustodyLine, EventMeta, Fitting, HandoverReceiptRecord,
  JsonObject, Slot,
} from './contracts.js';
import {
  addMinutes, assertRole, assertVersion, boolean, choice, equipmentKinds, fail, instant,
  integer, key, keys, object, present, text,
} from './contracts.js';
import type {Result} from './contracts.js';
import {assetAt, attachmentAt, caseAt, combinationAt, slotAt} from './state.js';
import type {Pending, View} from './state.js';
import {mismatch} from './station.js';
import {checkReceipt, custodyTime} from './custody.js';

const MAX_VERSION = Number.MAX_SAFE_INTEGER;
const natural = new Intl.Collator('en', {numeric: true});

/* ------------------------------------------------------------------ */
/* Derived views and invariants                                        */
/* ------------------------------------------------------------------ */

export function allCustodyLines(combo: CombinationRecord): CustodyLine[] {
  return combo.handoverReceipts.flatMap(receipt => receipt.lines);
}

function hasUnsettledLines(combo: CombinationRecord): boolean {
  return allCustodyLines(combo).some(line => !line.clearedAt);
}

/**
 * The current attachment is blocked when its last custody line was returned
 * and no replacement has been assigned yet. A freshly assigned replacement
 * has no line of its own yet, so the second handover must issue it.
 */
export function attachmentReplacementBlocked(combo: CombinationRecord): boolean {
  const lines = allCustodyLines(combo).filter(line =>
    line.itemType === 'attachment' && line.itemId === combo.attachmentId);
  const last = lines[lines.length - 1];
  return Boolean(last?.returnedAt);
}

export function deriveCombinationStatus(combo: CombinationRecord): CombinationStatus {
  const [first, second] = combo.segments;
  if (first.state === 'failed' || second.state === 'failed') {
    return 'failed';
  }
  if (first.state === 'cancelled' || second.state === 'cancelled') {
    return hasUnsettledLines(combo) ? 'cancel-pending' : 'cancelled';
  }
  if (first.state === 'cleared' && second.state === 'cleared' && !hasUnsettledLines(combo)) {
    return 'completed';
  }
  if (second.state !== 'booked') {
    return 'second-trial';
  }
  if (first.state === 'cleared') {
    return attachmentReplacementBlocked(combo) ? 'blocked-attachment' : 'second-scheduled';
  }
  if (first.state === 'fitted' || first.state === 'handed-over' || first.state === 'returned') {
    return 'first-trial';
  }
  return 'scheduled';
}

function advance(combo: CombinationRecord, patch: Partial<CombinationRecord>): CombinationRecord {
  const next: CombinationRecord = {...combo, ...patch, version: combo.version + 1};
  return {...next, status: deriveCombinationStatus(next)};
}

function pending(
  cx: CommandContext,
  action: string,
  item: {id: string; version: number; status: string},
  metadata: EventMeta,
  changes: readonly Change[],
): Pending {
  return {
    result: {id: item.id, version: item.version, status: item.status} satisfies Result,
    changes: [...changes],
    audits: [{action, actor: cx.actor.id, station: cx.actor.station, at: cx.now, metadata}],
  };
}

export function activeCombinationForCase(view: View, caseId: string): CombinationRecord | undefined {
  return [...view.combinations.values()].find(combo =>
    combo.caseId === caseId && combo.status !== 'completed' && combo.status !== 'cancelled');
}

/**
 * A family may not start a new booking while an attachment from one of their
 * combination receipts has not been returned and cleared through inspection.
 */
export function assertFamilyAttachmentClear(view: View, station: string, reference: string): void {
  for (const combo of view.combinations.values()) {
    if (combo.station !== station || combo.applicantReference !== reference) {
      continue;
    }
    const open = allCustodyLines(combo).find(line =>
      line.itemType === 'attachment' && !line.clearedAt);
    if (open) {
      fail('attachment_outstanding',
        'The family still holds attachment ' + open.serial + ' under receipt ' + open.receipt +
        '; it must be returned and inspected before a new booking');
    }
  }
}

export function attachmentFitIssues(attachment: Attachment, mains: readonly Asset[]): string[] {
  const needed = new Set(mains.map(asset => asset.kind));
  const issues: string[] = [];
  for (const kind of needed) {
    if (!attachment.fitsKinds.includes(kind)) {
      issues.push('mount-kind:' + kind);
    }
  }
  return issues;
}

function comboSpan(view: View, combo: CombinationRecord): {start: string; end: string} {
  const [first, second] = combo.segments;
  const firstSlot = present(view.slots.get(first.slotId), 'Combination appointment');
  const secondSlot = present(view.slots.get(second.slotId), 'Combination appointment');
  return {start: firstSlot.startsAt, end: secondSlot.endsAt};
}

function attachmentOverlap(
  view: View,
  station: string,
  attachmentId: string,
  start: string,
  end: string,
  ignoreCombinationId?: string,
): CombinationRecord | undefined {
  for (const combo of view.combinations.values()) {
    if (combo.station !== station || combo.id === ignoreCombinationId) {
      continue;
    }
    if (combo.status === 'completed' || combo.status === 'cancelled') {
      continue;
    }
    if (combo.attachmentId !== attachmentId) {
      continue;
    }
    const span = comboSpan(view, combo);
    if (span.start < end && start < span.end) {
      return combo;
    }
  }
  return undefined;
}

function settlementCaseChange(
  view: View,
  combo: CombinationRecord,
  cx: CommandContext,
): Change | undefined {
  if (combo.status !== 'completed' && combo.status !== 'cancelled') {
    return undefined;
  }
  const family = view.cases.get(combo.caseId);
  if (!family || family.combinationId !== combo.id) {
    return undefined;
  }
  if (combo.status === 'completed') {
    return {
      kind: 'case',
      value: {
        ...family, version: family.version + 1, status: 'closed',
        closedAt: cx.now, closeReason: 'combination-completed', combinationId: undefined,
      },
    };
  }
  return {
    kind: 'case',
    value: {...family, version: family.version + 1, status: 'assessed', combinationId: undefined},
  };
}

/* ------------------------------------------------------------------ */
/* Attachment registration                                             */
/* ------------------------------------------------------------------ */

export function registerAttachment(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'stock');
  const id = key(row, 'id');
  if (view.attachments.has(id)) {
    fail('duplicate_id', 'Identifier already exists');
  }
  const serial = text(row, 'serial');
  if ([...view.attachments.values()].some(attachment => attachment.serial === serial)) {
    return fail('serial_exists', 'An attachment with that serial is already registered');
  }
  const supported = keys(row, 'fitsKinds', equipmentKinds.length);
  const fitsKinds = equipmentKinds.filter(kind => supported.includes(kind));
  if (fitsKinds.length !== supported.length || fitsKinds.length === 0) {
    return fail('invalid_kinds', 'Attachment must list supported equipment kinds', 422);
  }
  const label = row.label === undefined ? undefined : text(row, 'label', 80);
  const item: Attachment = {
    id, serial, label, station: cx.actor.station, fitsKinds,
    version: 1, status: 'inspection',
  };
  return pending(cx, 'attachment-registered', item, {attachmentId: id},
    [{kind: 'attachment', value: item}]);
}

export function inspectAttachment(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'stock');
  const item = attachmentAt(view, key(row, 'attachmentId'), cx.actor);
  assertVersion(item, integer(row, 'attachmentVersion', 1, MAX_VERSION));
  if (item.status !== 'inspection') {
    return fail('attachment_state', 'Only an attachment awaiting inspection can be inspected');
  }
  const passed = boolean(row, 'passed');
  const note = text(row, 'note', 500);
  const revised: Attachment = {
    ...item, version: item.version + 1, status: passed ? 'available' : 'maintenance',
    inspectedAt: cx.now, inspectionNote: note, availableSince: passed ? cx.now : undefined,
  };
  return pending(cx, 'attachment-inspected', revised, {attachmentId: item.id},
    [{kind: 'attachment', value: revised}]);
}

export function attachmentInventory(view: View, actor: Actor) {
  assertRole(actor, 'stock', 'supervisor', 'intake', 'dispatch');
  return [...view.attachments.values()]
    .filter(item => item.station === actor.station)
    .sort((left, right) => natural.compare(left.id, right.id))
    .map(item => ({
      id: item.id, serial: item.serial, label: item.label, fitsKinds: item.fitsKinds,
      status: item.status, version: item.version, combinationId: item.combinationId,
      caseId: item.caseId, receipt: item.receipt, inspectedAt: item.inspectedAt,
      inspectionNote: item.inspectionNote, availableSince: item.availableSince,
    }));
}

/* ------------------------------------------------------------------ */
/* Combination planning query                                          */
/* ------------------------------------------------------------------ */

export interface CombinationSegmentCandidate {
  readonly index: 1 | 2;
  readonly assetId: string;
  readonly assetVersion: number;
  readonly serial: string;
  readonly widthMm: number;
  readonly slotId: string;
  readonly slotVersion: number;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly specialist: string;
}

export interface CombinationCandidate {
  readonly combinationKey: string;
  readonly segment1: CombinationSegmentCandidate;
  readonly segment2: CombinationSegmentCandidate;
  readonly attachmentId: string;
  readonly attachmentVersion: number;
  readonly attachmentSerial: string;
  readonly spanStart: string;
  readonly spanEnd: string;
}

export interface CombinationPlanResult {
  readonly asOf: string;
  readonly sequence: number;
  readonly caseId: string;
  readonly caseVersion: number;
  readonly assessmentRevision: number;
  readonly candidates: readonly CombinationCandidate[];
  readonly mainAssets: readonly {
    assetId: string; assetVersion: number; serial: string; widthMm: number;
    loadKg: number; features: readonly string[];
  }[];
  readonly segments: readonly {
    slotId: string; slotVersion: number; startsAt: string; endsAt: string; specialist: string;
    kinds: readonly string[];
  }[];
  readonly attachments: readonly {
    attachmentId: string; attachmentVersion: number; serial: string; fitsKinds: readonly string[];
  }[];
  readonly issues: Readonly<Record<string, number>>;
  readonly truncated: boolean;
}

function countIssue(issues: Map<string, number>, issue: string): void {
  issues.set(issue, (issues.get(issue) ?? 0) + 1);
}

function compareAssets(left: Asset, right: Asset): number {
  return left.widthMm - right.widthMm ||
    (left.availableSince ?? '').localeCompare(right.availableSince ?? '') ||
    natural.compare(left.id, right.id);
}

function compareSlots(left: Slot, right: Slot): number {
  return left.startsAt.localeCompare(right.startsAt) ||
    left.endsAt.localeCompare(right.endsAt) ||
    natural.compare(left.specialist, right.specialist) ||
    natural.compare(left.id, right.id);
}

export function combinationPlan(
  view: View,
  actor: Actor,
  id: string,
  at: string,
  maximum: number,
): CombinationPlanResult {
  assertRole(actor, 'intake', 'assessor', 'supervisor');
  const item = caseAt(view, id, actor);
  const assessment = item.assessment;
  if (item.status !== 'assessed' || !assessment) {
    return fail('case_state', 'Combination planning needs a current assessment and no allocation');
  }
  if (activeCombinationForCase(view, item.id)) {
    return fail('combination_exists', 'This case already has an active combination trial');
  }
  if (!Number.isSafeInteger(maximum) || maximum < 1 || maximum > 100) {
    return fail('invalid_limit', 'Plan limit must be between 1 and 100', 400);
  }
  const station = actor.station;
  const issues = new Map<string, number>();

  const mainAssets: Asset[] = [];
  for (const asset of view.assets.values()) {
    if (asset.station !== station || asset.kind !== assessment.kind) {
      continue;
    }
    if (asset.status !== 'available' || asset.withdrawal) {
      countIssue(issues, 'main:' + asset.status);
      continue;
    }
    const reasons = mismatch(asset, assessment);
    if (reasons.length) {
      for (const reason of reasons) {
        countIssue(issues, 'main:' + reason);
      }
      continue;
    }
    mainAssets.push(asset);
  }
  mainAssets.sort(compareAssets);

  const slots: Slot[] = [];
  for (const slot of view.slots.values()) {
    if (slot.station !== station) {
      continue;
    }
    if (slot.status !== 'available') {
      countIssue(issues, 'slot:' + slot.status);
    } else if (slot.startsAt <= at) {
      countIssue(issues, 'slot:already-started');
    } else if (slot.endsAt > item.targetAt) {
      countIssue(issues, 'slot:after-target');
    } else if (!slot.kinds.includes(assessment.kind)) {
      countIssue(issues, 'slot:different-kind');
    } else {
      slots.push(slot);
    }
  }
  slots.sort(compareSlots);

  const attachments: Attachment[] = [];
  for (const attachment of view.attachments.values()) {
    if (attachment.station !== station || attachment.status === 'retired') {
      continue;
    }
    if (attachment.status !== 'available') {
      countIssue(issues, 'attachment:' + attachment.status);
      continue;
    }
    if (!attachment.fitsKinds.includes(assessment.kind)) {
      countIssue(issues, 'attachment:different-kind');
      continue;
    }
    attachments.push(attachment);
  }
  attachments.sort((left, right) => natural.compare(left.id, right.id));

  const slotPairs: [Slot, Slot][] = [];
  for (let first = 0; first < slots.length; first += 1) {
    for (let second = first + 1; second < slots.length; second += 1) {
      const left = present(slots[first], 'Slot');
      const right = present(slots[second], 'Slot');
      if (right.startsAt >= left.endsAt) {
        slotPairs.push([left, right]);
      }
    }
  }
  const assetPairs: [Asset, Asset][] = [];
  for (let first = 0; first < mainAssets.length; first += 1) {
    for (let second = 0; second < mainAssets.length; second += 1) {
      if (first !== second) {
        assetPairs.push([present(mainAssets[first], 'Main device'), present(mainAssets[second], 'Main device')]);
      }
    }
  }

  const candidates: CombinationCandidate[] = [];
  let truncated = false;
  outer: for (const [slotFirst, slotSecond] of slotPairs) {
    for (const [assetFirst, assetSecond] of assetPairs) {
      for (const attachment of attachments) {
        if (candidates.length >= maximum) {
          truncated = true;
          break outer;
        }
        const overlap = attachmentOverlap(view, station, attachment.id,
          slotFirst.startsAt, slotSecond.endsAt);
        if (overlap) {
          countIssue(issues, 'attachment:overlap');
          continue;
        }
        if (attachmentFitIssues(attachment, [assetFirst, assetSecond]).length) {
          countIssue(issues, 'attachment:incompatible');
          continue;
        }
        candidates.push({
          combinationKey: [
            assetFirst.id, slotFirst.id, assetSecond.id, slotSecond.id, attachment.id,
          ].join('|'),
          segment1: {
            index: 1, assetId: assetFirst.id, assetVersion: assetFirst.version,
            serial: assetFirst.serial, widthMm: assetFirst.widthMm,
            slotId: slotFirst.id, slotVersion: slotFirst.version,
            startsAt: slotFirst.startsAt, endsAt: slotFirst.endsAt, specialist: slotFirst.specialist,
          },
          segment2: {
            index: 2, assetId: assetSecond.id, assetVersion: assetSecond.version,
            serial: assetSecond.serial, widthMm: assetSecond.widthMm,
            slotId: slotSecond.id, slotVersion: slotSecond.version,
            startsAt: slotSecond.startsAt, endsAt: slotSecond.endsAt, specialist: slotSecond.specialist,
          },
          attachmentId: attachment.id, attachmentVersion: attachment.version,
          attachmentSerial: attachment.serial,
          spanStart: slotFirst.startsAt, spanEnd: slotSecond.endsAt,
        });
      }
    }
  }

  return {
    asOf: at, sequence: view.sequence, caseId: item.id, caseVersion: item.version,
    assessmentRevision: assessment.revision, candidates,
    mainAssets: mainAssets.map(asset => ({
      assetId: asset.id, assetVersion: asset.version, serial: asset.serial,
      widthMm: asset.widthMm, loadKg: asset.loadKg, features: asset.features,
    })),
    segments: slots.map(slot => ({
      slotId: slot.id, slotVersion: slot.version, startsAt: slot.startsAt, endsAt: slot.endsAt,
      specialist: slot.specialist, kinds: slot.kinds,
    })),
    attachments: attachments.map(attachment => ({
      attachmentId: attachment.id, attachmentVersion: attachment.version,
      serial: attachment.serial, fitsKinds: attachment.fitsKinds,
    })),
    issues: Object.fromEntries([...issues.entries()].sort(([left], [right]) => natural.compare(left, right))),
    truncated,
  };
}

/* ------------------------------------------------------------------ */
/* Booking a combination                                               */
/* ------------------------------------------------------------------ */

interface SegmentRef {
  readonly index: 1 | 2;
  readonly assetId: string;
  readonly assetVersion: number;
  readonly slotId: string;
  readonly slotVersion: number;
}

function segmentRef(row: JsonObject, position: 1 | 2): SegmentRef {
  const index = integer(row, 'index', 1, 2);
  if (index !== position) {
    return fail('invalid_field', 'Segment index must be ' + position, 400);
  }
  return {
    index: position,
    assetId: key(row, 'assetId'),
    assetVersion: integer(row, 'assetVersion', 1, MAX_VERSION),
    slotId: key(row, 'slotId'),
    slotVersion: integer(row, 'slotVersion', 1, MAX_VERSION),
  };
}

function flatSegment(row: JsonObject, prefix: 'first' | 'second'): JsonObject {  const cap = prefix === 'first' ? 'First' : 'Second';
  return {
    index: prefix === 'first' ? 1 : 2,
    assetId: row[prefix + 'AssetId'] ?? row['segment' + cap + 'AssetId'],
    assetVersion: row[prefix + 'AssetVersion'] ?? row['segment' + cap + 'AssetVersion'],
    slotId: row[prefix + 'SlotId'] ?? row['segment' + cap + 'SlotId'],
    slotVersion: row[prefix + 'SlotVersion'] ?? row['segment' + cap + 'SlotVersion'],
  };
}

function readReserveSegments(row: JsonObject): [SegmentRef, SegmentRef] {
  const raw = row.segments;
  if (Array.isArray(raw)) {
    if (raw.length !== 2) {
      return fail('invalid_field', 'segments must contain exactly two segments', 400);
    }
    return [segmentRef(object(raw[0]), 1), segmentRef(object(raw[1]), 2)];
  }
  if (row.segment1 && typeof row.segment1 === 'object' && !Array.isArray(row.segment1)) {
    if (row.segment2 && typeof row.segment2 === 'object' && !Array.isArray(row.segment2)) {
      return [segmentRef(object(row.segment1), 1), segmentRef(object(row.segment2), 2)];
    }
  }
  return [segmentRef(flatSegment(row, 'first'), 1), segmentRef(flatSegment(row, 'second'), 2)];
}

function arrivalExpiry(slot: Slot): string {
  const minutes = (Date.parse(slot.endsAt) - Date.parse(slot.startsAt)) / 60_000;
  return addMinutes(slot.startsAt, Math.min(15, minutes));
}

function keyAny(row: JsonObject, fields: readonly string[]): string {
  for (const field of fields) {
    if (row[field] !== undefined) {
      return key(row, field);
    }
  }
  return fail('invalid_field', 'Missing identifier: ' + fields.join(' / '), 400);
}

function versionAny(row: JsonObject, fields: readonly string[]): number {
  for (const field of fields) {
    if (row[field] !== undefined) {
      return integer(row, field, 1, MAX_VERSION);
    }
  }
  return integer(row, fields[0] ?? 'version', 1, MAX_VERSION);
}

export function reserveCombination(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'intake');
  const family = caseAt(view, key(row, 'caseId'), cx.actor);
  assertVersion(family, integer(row, 'caseVersion', 1, MAX_VERSION));
  if (family.status !== 'assessed') {
    return fail('case_state', 'A combination trial needs an assessed case without an allocation');
  }
  const assessment = present(family.assessment, 'Assessment');
  if (activeCombinationForCase(view, family.id)) {
    return fail('combination_exists', 'This family already has an active combination trial');
  }
  assertFamilyAttachmentClear(view, cx.actor.station, family.applicant.reference);

  const attachment = attachmentAt(view, key(row, 'attachmentId'), cx.actor);
  assertVersion(attachment, integer(row, 'attachmentVersion', 1, MAX_VERSION));
  if (attachment.status !== 'available') {
    return fail('attachment_unavailable', 'The attachment must be registered, inspected and available');
  }

  const refs = readReserveSegments(row);
  const loaded = refs.map(ref => {
    const asset = assetAt(view, ref.assetId, cx.actor);
    assertVersion(asset, ref.assetVersion);
    const slot = slotAt(view, ref.slotId, cx.actor);
    assertVersion(slot, ref.slotVersion);
    return {ref, asset, slot};
  });
  const [first, second] = loaded;
  if (!first || !second) {
    return fail('invalid_field', 'Two segments are required', 400);
  }
  if (first.asset.id === second.asset.id) {
    return fail('combination_pair', 'The two segments must use two distinct main devices');
  }
  if (first.slot.id === second.slot.id) {
    return fail('combination_pair', 'The two segments must use two distinct appointments');
  }
  if (second.slot.startsAt < first.slot.endsAt) {
    return fail('segment_order', 'The second segment must start after the first appointment ends', 422);
  }

  for (const entry of loaded) {
    const issues = mismatch(entry.asset, assessment);
    if (issues.length) {
      return fail('equipment_mismatch', issues.join(', '), 422);
    }
    if (entry.asset.status !== 'available' || entry.asset.withdrawal) {
      return fail('unavailable', 'Every main device must be free and cleared');
    }
    if (entry.slot.status !== 'available') {
      return fail('unavailable', 'Every appointment must be free');
    }
    instant({startsAt: entry.slot.startsAt}, 'startsAt');
    if (entry.slot.startsAt <= cx.now) {
      return fail('invalid_time', 'Appointment start must be in the future', 422);
    }
    if (!entry.slot.kinds.includes(assessment.kind)) {
      return fail('appointment_mismatch', 'An appointment is not for this equipment kind', 422);
    }
    if (entry.slot.endsAt > family.targetAt) {
      return fail('appointment_too_late', 'An appointment ends after the case target date', 422);
    }
  }

  if (attachmentFitIssues(attachment, [first.asset, second.asset]).length) {
    return fail('attachment_incompatible', 'The attachment must fit both main devices', 422);
  }
  const overlapping = attachmentOverlap(
    view, cx.actor.station, attachment.id, first.slot.startsAt, second.slot.endsAt);
  if (overlapping) {
    return fail('attachment_overlap',
      'This attachment is already scheduled for an overlapping household: ' + overlapping.id);
  }

  const combinationId = key(row, 'combinationId');
  if (view.combinations.has(combinationId)) {
    return fail('duplicate_id', 'Combination identifier already exists');
  }

  const segmentFor = (position: 1 | 2, entry: {asset: Asset; slot: Slot}): CombinationSegment => ({
    index: position,
    mainAssetId: entry.asset.id,
    slotId: entry.slot.id,
    assessmentRevision: assessment.revision,
    expiresAt: arrivalExpiry(entry.slot),
    state: 'booked',
  });
  const combination: CombinationRecord = {
    id: combinationId,
    station: cx.actor.station,
    caseId: family.id,
    applicantReference: family.applicant.reference,
    assessmentRevision: assessment.revision,
    version: 1,
    status: 'scheduled',
    createdAt: cx.now,
    createdBy: cx.actor.id,
    segments: [segmentFor(1, first), segmentFor(2, second)],
    attachmentId: attachment.id,
    attachmentVersion: attachment.version,
    handoverReceipts: [],
    returnReceipts: [],
    replacements: [],
  };
  const revisedCase = {...family, version: family.version + 1, combinationId};
  const assetFirst: Asset = {...first.asset, version: first.asset.version + 1, status: 'held', caseId: family.id};
  const assetSecond: Asset = {...second.asset, version: second.asset.version + 1, status: 'held', caseId: family.id};
  const slotFirst: Slot = {...first.slot, version: first.slot.version + 1, status: 'held', caseId: family.id};
  const slotSecond: Slot = {...second.slot, version: second.slot.version + 1, status: 'held', caseId: family.id};

  return pending(cx, 'combination-reserved', combination, {
    caseId: family.id, combinationId, assetId: first.asset.id, slotId: first.slot.id,
    attachmentId: attachment.id,
  }, [
    {kind: 'combination', value: combination},
    {kind: 'case', value: revisedCase},
    {kind: 'asset', value: assetFirst},
    {kind: 'asset', value: assetSecond},
    {kind: 'slot', value: slotFirst},
    {kind: 'slot', value: slotSecond},
  ]);
}

/* ------------------------------------------------------------------ */
/* Segment fitting                                                     */
/* ------------------------------------------------------------------ */

export function fitCombination(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'assessor');
  const combo = combinationAt(view, key(row, 'combinationId'), cx.actor);
  assertVersion(combo, integer(row, 'combinationVersion', 1, MAX_VERSION));
  const segmentIndex = integer(row, 'segment', 1, 2);
  const segment = present(combo.segments[segmentIndex - 1], 'Combination segment');
  if (segment.state !== 'booked') {
    return fail('segment_state', 'This segment is not awaiting a fitting');
  }
  const slot = slotAt(view, segment.slotId, cx.actor);
  if (slot.specialist !== cx.actor.id) {
    return fail('forbidden', 'Only the assigned specialist can register this appointment', 403);
  }
  if (cx.now < slot.startsAt || cx.now >= segment.expiresAt) {
    return fail('appointment_window', 'The arrival window is not open');
  }
  const satisfactory = boolean(row, 'satisfactory');
  const fitting: Fitting = {
    satisfactory, at: cx.now, assessor: cx.actor.id, evidence: text(row, 'evidence', 500),
  };
  const segments = combo.segments.map((current, index) =>
    index === segmentIndex - 1
      ? {...current, state: (satisfactory ? 'fitted' : 'failed') as CombinationSegment['state'], fitting}
      : current,
  ) as [CombinationSegment, CombinationSegment];
  const revised = advance(combo, {segments});
  const changes: Change[] = [
    {kind: 'combination', value: revised},
    {kind: 'slot', value: {...slot, version: slot.version + 1, status: 'used' as const}},
  ];
  if (!satisfactory) {
    const asset = assetAt(view, segment.mainAssetId, cx.actor);
    changes.push({
      kind: 'asset',
      value: {...asset, version: asset.version + 1, status: 'inspection' as const, caseId: undefined},
    });
  }
  return pending(cx, 'combination-fitting-registered', revised, {
    caseId: combo.caseId, combinationId: combo.id, segment: segmentIndex,
    assetId: segment.mainAssetId, slotId: slot.id,
  }, changes);
}

/* ------------------------------------------------------------------ */
/* Multi-item handover                                                 */
/* ------------------------------------------------------------------ */

interface IssuedLine {
  readonly itemType: 'main' | 'attachment';
  readonly itemId: string;
  readonly serial: string;
}

function readIssuedLines(row: JsonObject, expected: readonly IssuedLine[]): IssuedLine[] {
  if (Array.isArray(row.items)) {
    if (row.items.length < 1 || row.items.length > 4) {
      return fail('invalid_field', 'Handover items must list between 1 and 4 physical items', 400);
    }
    return row.items.map(value => {
      const entry = object(value);
      return {
        itemType: choice(entry, 'itemType', ['main', 'attachment'] as const),
        itemId: key(entry, 'itemId'),
        serial: text(entry, 'serial'),
      };
    });
  }
  if (Array.isArray(row.serials)) {
    return row.serials.map(value => {
      const serial = text({serial: value}, 'serial');
      const match = expected.find(line => line.serial === serial);
      if (!match) {
        return fail('handover_mismatch', 'Serial ' + serial + ' is not part of this handover');
      }
      return match;
    });
  }
  return fail('invalid_field',
    'Provide items as [{itemType, itemId, serial}] or a serials list', 400);
}

function verifyIssuedLines(actual: readonly IssuedLine[], expected: readonly IssuedLine[]): void {
  if (actual.length !== expected.length) {
    fail('handover_mismatch', 'The recorded items must match the planned physical set');
  }
  const remaining = new Map(expected.map(line => [line.itemId + '|' + line.itemType, line]));
  for (const line of actual) {
    const match = remaining.get(line.itemId + '|' + line.itemType);
    if (!match || match.serial !== line.serial) {
      fail('handover_mismatch', 'A handover line does not match the allocated physical item');
    }
    remaining.delete(line.itemId + '|' + line.itemType);
  }
  if (remaining.size > 0) {
    fail('handover_mismatch', 'Every planned item must be recorded on the handover receipt');
  }
}

export function handoverCombination(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'dispatch');
  const combo = combinationAt(view, key(row, 'combinationId'), cx.actor);
  assertVersion(combo, integer(row, 'combinationVersion', 1, MAX_VERSION));
  const segmentIndex = integer(row, 'segment', 1, 2);
  const segment = present(combo.segments[segmentIndex - 1], 'Combination segment');
  if (segment.state !== 'fitted' || !segment.fitting?.satisfactory) {
    return fail('segment_state', 'The segment needs a satisfactory registered fitting before handover');
  }
  const mainAsset = assetAt(view, segment.mainAssetId, cx.actor);
  if (mainAsset.withdrawal) {
    return fail('withdrawn_asset', 'A withdrawn main device cannot be handed over');
  }
  custodyTime(cx.now, segment.fitting.at, 'Handover');
  const dueAt = instant(row, 'dueAt');
  if (dueAt <= cx.now) {
    return fail('invalid_time', 'Due date must be in the future', 422);
  }
  const receiptId = checkReceipt(view, cx.actor, key(row, 'receipt'), 'handover');

  const attachment = attachmentAt(view, combo.attachmentId, cx.actor);
  const attachmentLines = allCustodyLines(combo).filter(line =>
    line.itemType === 'attachment' && line.itemId === attachment.id);
  const openAttachmentLine = attachmentLines.find(line => !line.returnedAt);

  const expected: IssuedLine[] = [
    {itemType: 'main', itemId: mainAsset.id, serial: mainAsset.serial},
  ];
  let issuedAttachment: Attachment | undefined;

  if (segmentIndex === 1) {
    if (openAttachmentLine) {
      return fail('attachment_already_on_loan',
        'The attachment is already recorded as issued on this combination');
    }
    if (attachment.status !== 'available') {
      return fail('attachment_unavailable', 'The attachment is not ready to issue');
    }
    issuedAttachment = attachment;
    expected.push({itemType: 'attachment', itemId: attachment.id, serial: attachment.serial});
  } else if (openAttachmentLine) {
    // The same accessory is already in the family's home under the first receipt.
    const confirmId = row.attachmentId === undefined ? undefined : key(row, 'attachmentId');
    const confirmSerial = row.attachmentSerial === undefined ? undefined : text(row, 'attachmentSerial');
    if (confirmId !== undefined && confirmId !== openAttachmentLine.itemId) {
      return fail('attachment_mismatch', 'The confirmed attachment is not the one already loaned to this family');
    }
    if (confirmSerial !== undefined && confirmSerial !== openAttachmentLine.serial) {
      return fail('attachment_mismatch', 'The attachment serial does not match the loaned item');
    }
  } else if (attachmentLines.length === 0) {
    // A confirmed replacement (or the first issue of the current attachment at segment 2).
    if (attachment.status !== 'available') {
      return fail('attachment_unavailable', 'The replacement attachment is not inspected and available');
    }
    issuedAttachment = attachment;
    expected.push({itemType: 'attachment', itemId: attachment.id, serial: attachment.serial});
  } else {
    return fail('attachment_replacement_required',
      'The previous attachment was returned early; confirm a compatible replacement before this handover');
  }

  const actual = readIssuedLines(row, expected);
  for (const line of actual) {
    if (line.itemType === 'attachment' && openAttachmentLine &&
      line.itemId === openAttachmentLine.itemId) {
      return fail('attachment_already_on_loan',
        'This is the same attachment already loaned to the family; record only the new main device');
    }
  }
  verifyIssuedLines(actual, expected);

  const lines: CustodyLine[] = actual.map(line => ({
    itemType: line.itemType,
    itemId: line.itemId,
    serial: line.serial,
    handedOverAt: cx.now,
    receipt: receiptId,
  }));
  const receiptRecord: HandoverReceiptRecord = {
    id: receiptId, at: cx.now, officer: cx.actor.id,
    segment: segmentIndex as 1 | 2, dueAt, lines,
  };
  const segments = combo.segments.map((current, index) =>
    index === segmentIndex - 1
      ? {...current, state: 'handed-over' as const, handoverReceipt: receiptId, handoverAt: cx.now, dueAt}
      : current,
  ) as [CombinationSegment, CombinationSegment];
  const revised = advance(combo, {
    segments,
    handoverReceipts: [...combo.handoverReceipts, receiptRecord],
  });

  const changes: Change[] = [
    {kind: 'combination', value: revised},
    {kind: 'asset', value: {...mainAsset, version: mainAsset.version + 1, status: 'on-loan' as const}},
  ];
  if (issuedAttachment) {
    changes.push({
      kind: 'attachment',
      value: {
        ...issuedAttachment, version: issuedAttachment.version + 1, status: 'on-loan' as const,
        combinationId: combo.id, caseId: combo.caseId, receipt: receiptId,
      },
    });
  }
  return pending(cx, 'combination-handed-over', revised, {
    caseId: combo.caseId, combinationId: combo.id, segment: segmentIndex,
    assetId: mainAsset.id, attachmentId: issuedAttachment?.id ?? openAttachmentLine?.itemId,
  }, changes);
}

/* ------------------------------------------------------------------ */
/* Returns and clearance                                               */
/* ------------------------------------------------------------------ */

function updateReceiptLine(
  receipt: HandoverReceiptRecord,
  line: CustodyLine,
  patch: Partial<CustodyLine>,
): HandoverReceiptRecord {
  return {
    ...receipt,
    lines: receipt.lines.map(current => current === line ? {...current, ...patch} : current),
  };
}

export function acceptCombinationReturn(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'dispatch');
  const combo = combinationAt(view, key(row, 'combinationId'), cx.actor);
  assertVersion(combo, integer(row, 'combinationVersion', 1, MAX_VERSION));
  const itemType = choice(row, 'itemType', ['main', 'attachment'] as const);
  const serial = text(row, 'serial');
  const receiptId = checkReceipt(view, cx.actor, key(row, 'receipt'), 'returnReceipt');
  const condition = choice(row, 'condition', ['clear', 'damaged', 'unknown'] as const);

  let targetReceipt: HandoverReceiptRecord;
  let targetLine: CustodyLine;
  let segmentIndex: 1 | 2 | undefined;
  let itemId: string;
  let assetChange: Change | undefined;
  let attachmentChange: Change | undefined;
  let segmentPatch: Partial<CombinationSegment> | undefined;

  if (itemType === 'main') {
    segmentIndex = integer(row, 'segment', 1, 2) as 1 | 2;
    const segment = present(combo.segments[segmentIndex - 1], 'Combination segment');
    if (segment.state !== 'handed-over') {
      return fail('segment_state', 'This segment has no handover awaiting return');
    }
    targetReceipt = present(
      combo.handoverReceipts.find(receipt => receipt.id === segment.handoverReceipt),
      'Handover receipt');
    targetLine = present(targetReceipt.lines.find(line => line.itemType === 'main'), 'Main receipt line');
    const asset = assetAt(view, segment.mainAssetId, cx.actor);
    if (serial !== asset.serial || serial !== targetLine.serial) {
      return fail('return_mismatch', 'The returned serial does not match the recorded main device');
    }
    custodyTime(cx.now, targetLine.handedOverAt, 'Return');
    itemId = targetLine.itemId;
    assetChange = {
      kind: 'asset',
      value: {...asset, version: asset.version + 1, status: 'inspection' as const},
    };
    segmentPatch = {
      state: 'returned', returnReceipt: receiptId, returnedAt: cx.now, returnCondition: condition,
    };
  } else {
    const attachmentId = key(row, 'attachmentId');
    const attachment = attachmentAt(view, attachmentId, cx.actor);
    const match = combo.handoverReceipts
      .flatMap(receipt => receipt.lines.map(line => ({receipt, line})))
      .find(entry => entry.line.itemType === 'attachment' &&
        entry.line.itemId === attachmentId && !entry.line.returnedAt);
    if (!match) {
      return fail('custody_state', 'This attachment has no open return under the combination');
    }
    targetReceipt = match.receipt;
    targetLine = match.line;
    segmentIndex = targetReceipt.segment;
    if (serial !== attachment.serial || serial !== targetLine.serial) {
      return fail('return_mismatch', 'The returned serial does not match the recorded attachment');
    }
    custodyTime(cx.now, targetLine.handedOverAt, 'Return');
    itemId = attachment.id;
    attachmentChange = {
      kind: 'attachment',
      value: {...attachment, version: attachment.version + 1, status: 'inspection' as const},
    };
  }

  const updatedReceipt = updateReceiptLine(targetReceipt, targetLine, {
    returnedAt: cx.now, returnReceipt: receiptId, condition,
  });
  const returnRecord = {
    id: receiptId, at: cx.now, officer: cx.actor.id, segment: segmentIndex,
    itemType, itemId, serial, condition,
  } satisfies CombinationRecord['returnReceipts'][number];

  let segments = combo.segments;
  if (segmentPatch && segmentIndex !== undefined) {
    segments = combo.segments.map((current, index) =>
      index === segmentIndex - 1 ? {...current, ...segmentPatch} : current,
    ) as [CombinationSegment, CombinationSegment];
  }
  const revised = advance(combo, {
    segments,
    handoverReceipts: combo.handoverReceipts.map(receipt =>
      receipt.id === updatedReceipt.id ? updatedReceipt : receipt),
    returnReceipts: [...combo.returnReceipts, returnRecord],
  });

  const changes: Change[] = [{kind: 'combination', value: revised}];
  if (assetChange) {
    changes.push(assetChange);
  }
  if (attachmentChange) {
    changes.push(attachmentChange);
  }
  return pending(cx, 'combination-returned', revised, {
    caseId: combo.caseId, combinationId: combo.id, segment: segmentIndex,
    assetId: itemType === 'main' ? itemId : undefined,
    attachmentId: itemType === 'attachment' ? itemId : undefined,
  }, changes);
}

export function clearCombinationReturn(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'stock');
  const combo = combinationAt(view, key(row, 'combinationId'), cx.actor);
  assertVersion(combo, integer(row, 'combinationVersion', 1, MAX_VERSION));
  const itemType = choice(row, 'itemType', ['main', 'attachment'] as const);
  const passed = boolean(row, 'passed');
  const note = text(row, 'note', 500);

  let targetReceipt: HandoverReceiptRecord;
  let targetLine: CustodyLine;
  let segmentIndex: 1 | 2 | undefined;
  let resourceChange: Change;
  let segmentPatch: Partial<CombinationSegment> | undefined;
  let metadata: EventMeta = {caseId: combo.caseId, combinationId: combo.id};

  if (itemType === 'main') {
    segmentIndex = integer(row, 'segment', 1, 2) as 1 | 2;
    const segment = present(combo.segments[segmentIndex - 1], 'Combination segment');
    if (segment.state !== 'returned') {
      return fail('segment_state', 'Only a returned segment can be cleared');
    }
    const asset = assetAt(view, segment.mainAssetId, cx.actor);
    targetReceipt = present(
      combo.handoverReceipts.find(receipt => receipt.id === segment.handoverReceipt),
      'Handover receipt');
    targetLine = present(targetReceipt.lines.find(line => line.itemType === 'main'), 'Main receipt line');
    if (!targetLine.returnedAt || targetLine.clearedAt) {
      return fail('custody_state', 'The main device line is not awaiting clearance');
    }
    resourceChange = {
      kind: 'asset',
      value: {
        ...asset, version: asset.version + 1,
        status: passed && !asset.withdrawal ? 'available' : 'maintenance',
        caseId: undefined, inspectedAt: cx.now, inspectionNote: note,
        availableSince: passed && !asset.withdrawal ? cx.now : undefined,
      } satisfies Asset,
    };
    segmentPatch = {state: 'cleared', clearedAt: cx.now, clearPassed: passed};
    metadata = {...metadata, segment: segmentIndex, assetId: asset.id};
  } else {
    const attachmentId = key(row, 'attachmentId');
    const attachment = attachmentAt(view, attachmentId, cx.actor);
    const match = combo.handoverReceipts
      .flatMap(receipt => receipt.lines.map(line => ({receipt, line})))
      .find(entry => entry.line.itemType === 'attachment' && entry.line.itemId === attachmentId &&
        entry.line.returnedAt && !entry.line.clearedAt);
    if (!match) {
      return fail('custody_state', 'The attachment line is not awaiting inspection clearance');
    }
    targetReceipt = match.receipt;
    targetLine = match.line;
    segmentIndex = match.receipt.segment;
    resourceChange = {
      kind: 'attachment',
      value: {
        ...attachment, version: attachment.version + 1,
        status: passed ? 'available' : 'maintenance',
        combinationId: undefined, caseId: undefined, receipt: undefined,
        inspectedAt: cx.now, inspectionNote: note,
        availableSince: passed ? cx.now : undefined,
      } satisfies Attachment,
    };
    metadata = {...metadata, segment: segmentIndex, attachmentId: attachment.id};
  }

  const updatedReceipt = updateReceiptLine(targetReceipt, targetLine, {
    clearedAt: cx.now, clearPassed: passed, clearanceNote: note,
  });
  let segments = combo.segments;
  if (segmentPatch && segmentIndex !== undefined) {
    segments = combo.segments.map((current, index) =>
      index === segmentIndex - 1 ? {...current, ...segmentPatch} : current,
    ) as [CombinationSegment, CombinationSegment];
  }
  const revised = advance(combo, {
    segments,
    handoverReceipts: combo.handoverReceipts.map(receipt =>
      receipt.id === updatedReceipt.id ? updatedReceipt : receipt),
  });
  const changes: Change[] = [{kind: 'combination', value: revised}, resourceChange];
  const caseChange = settlementCaseChange(view, revised, cx);
  if (caseChange) {
    changes.push(caseChange);
  }
  return pending(cx, 'combination-cleared', revised, metadata, changes);
}

/* ------------------------------------------------------------------ */
/* Attachment replacement after early damaged return                   */
/* ------------------------------------------------------------------ */

export function replaceCombinationAttachment(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'intake', 'stock', 'supervisor');
  const combo = combinationAt(view, key(row, 'combinationId'), cx.actor);
  assertVersion(combo, integer(row, 'combinationVersion', 1, MAX_VERSION));
  if (combo.status === 'completed' || combo.status === 'cancelled' || combo.status === 'failed') {
    return fail('combination_state', 'The combination is already settled');
  }
  const second = combo.segments[1];
  if (!second || (second.state !== 'booked' && second.state !== 'fitted')) {
    return fail('segment_state', 'A replacement can only be confirmed before the second handover');
  }
  const oldAttachment = attachmentAt(view, combo.attachmentId, cx.actor);
  const oldLines = allCustodyLines(combo).filter(line =>
    line.itemType === 'attachment' && line.itemId === oldAttachment.id);
  const lastOld = oldLines[oldLines.length - 1];
  if (!lastOld || !lastOld.returnedAt) {
    return fail('attachment_state',
      'The current attachment must be returned before a replacement is confirmed');
  }
  const replacementId = keyAny(row, ['attachmentId', 'newAttachmentId', 'replacementAttachmentId']);
  const replacement = attachmentAt(view, replacementId, cx.actor);
  assertVersion(replacement, versionAny(row, ['attachmentVersion', 'newAttachmentVersion']));
  if (replacement.id === oldAttachment.id) {
    return fail('replacement_same', 'A replacement must be a different attachment');
  }
  if (replacement.status !== 'available') {
    return fail('attachment_unavailable', 'The replacement attachment must be inspected and available');
  }
  const [firstSegment, secondSegment] = combo.segments;
  const firstAsset = assetAt(view, firstSegment.mainAssetId, cx.actor);
  const secondAsset = assetAt(view, secondSegment.mainAssetId, cx.actor);
  if (attachmentFitIssues(replacement, [firstAsset, secondAsset]).length) {
    return fail('attachment_incompatible', 'The replacement must fit both main devices', 422);
  }
  const firstSlot = slotAt(view, firstSegment.slotId, cx.actor);
  const secondSlot = slotAt(view, secondSegment.slotId, cx.actor);
  const overlap = attachmentOverlap(view, cx.actor.station, replacement.id,
    firstSlot.startsAt, secondSlot.endsAt, combo.id);
  if (overlap) {
    return fail('attachment_overlap', 'The replacement is scheduled for an overlapping household');
  }
  const reason = row.reason === undefined ? undefined : text(row, 'reason', 500);
  const record = {
    fromAttachmentId: oldAttachment.id,
    toAttachmentId: replacement.id,
    at: cx.now,
    officer: cx.actor.id,
    reason,
  };
  const revised = advance(combo, {
    attachmentId: replacement.id,
    attachmentVersion: replacement.version,
    replacements: [...combo.replacements, record],
  });
  return pending(cx, 'combination-attachment-replaced', revised, {
    caseId: combo.caseId, combinationId: combo.id, attachmentId: replacement.id, reason,
  }, [{kind: 'combination', value: revised}]);
}

/* ------------------------------------------------------------------ */
/* Cancellation                                                        */
/* ------------------------------------------------------------------ */

export function cancelSecondSegment(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'intake', 'supervisor');
  const combo = combinationAt(view, key(row, 'combinationId'), cx.actor);
  assertVersion(combo, integer(row, 'combinationVersion', 1, MAX_VERSION));
  const [first, second] = combo.segments;
  if (!first || !second) {
    return fail('invalid_field', 'Combination segments are missing', 400);
  }
  if (second.state !== 'booked') {
    return fail('segment_state', 'Only the unhanded second segment can be cancelled');
  }
  if (first.state === 'booked') {
    return fail('combination_state', 'Record the first segment trial before cancelling the second');
  }
  const reason = text(row, 'reason', 500);
  const slot = slotAt(view, second.slotId, cx.actor);
  const asset = assetAt(view, second.mainAssetId, cx.actor);
  const releasedSlot: Slot = {
    ...slot, version: slot.version + 1,
    status: cx.now >= slot.startsAt ? 'cancelled' : 'available', caseId: undefined,
  };
  const releasedAsset: Asset = {
    ...asset, version: asset.version + 1, status: 'available', caseId: undefined,
    availableSince: cx.now,
  };
  const segments = combo.segments.map((current, index) =>
    index === 1 ? {...current, state: 'cancelled' as const, cancelReason: reason} : current,
  ) as [CombinationSegment, CombinationSegment];
  const revised = advance(combo, {segments, cancelReason: reason});
  const changes: Change[] = [
    {kind: 'combination', value: revised},
    {kind: 'slot', value: releasedSlot},
    {kind: 'asset', value: releasedAsset},
  ];
  const caseChange = settlementCaseChange(view, revised, cx);
  if (caseChange) {
    changes.push(caseChange);
  }
  return pending(cx, 'combination-second-cancelled', revised, {
    caseId: combo.caseId, combinationId: combo.id, assetId: asset.id, slotId: slot.id, reason,
  }, changes);
}

export function cancelCombination(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'intake', 'supervisor');
  const combo = combinationAt(view, key(row, 'combinationId'), cx.actor);
  assertVersion(combo, integer(row, 'combinationVersion', 1, MAX_VERSION));
  if (combo.status === 'completed' || combo.status === 'cancelled') {
    return fail('combination_state', 'The combination is already settled');
  }
  const reason = text(row, 'reason', 500);
  const changes: Change[] = [];
  const segments = combo.segments.map((segment): CombinationSegment => {
    if (segment.state === 'booked') {
      const asset = assetAt(view, segment.mainAssetId, cx.actor);
      const slot = slotAt(view, segment.slotId, cx.actor);
      changes.push({
        kind: 'asset',
        value: {...asset, version: asset.version + 1, status: 'available' as const,
          caseId: undefined, availableSince: cx.now},
      });
      changes.push({
        kind: 'slot',
        value: {...slot, version: slot.version + 1,
          status: cx.now >= slot.startsAt ? 'cancelled' as const : 'available' as const,
          caseId: undefined},
      });
      return {...segment, state: 'cancelled' as const, cancelReason: reason};
    }
    if (segment.state === 'fitted') {
      const asset = assetAt(view, segment.mainAssetId, cx.actor);
      changes.push({
        kind: 'asset',
        value: {...asset, version: asset.version + 1, status: 'inspection' as const,
          caseId: undefined, availableSince: undefined},
      });
      return {...segment, state: 'cancelled' as const, cancelReason: reason};
    }
    return segment;
  }) as [CombinationSegment, CombinationSegment];
  const revised = advance(combo, {segments, cancelReason: reason});
  changes.unshift({kind: 'combination', value: revised});
  const caseChange = settlementCaseChange(view, revised, cx);
  if (caseChange) {
    changes.push(caseChange);
  }
  return pending(cx, 'combination-cancelled', revised, {
    caseId: combo.caseId, combinationId: combo.id, reason,
  }, changes);
}

/* ------------------------------------------------------------------ */
/* Queries for desks and case views                                    */
/* ------------------------------------------------------------------ */

/**
 * Segment-oriented cancellation alias: segment 2 is the headline
 * "cancel the second trial after the first segment" operation.
 */
export function cancelCombinationSegment(view: View, cx: CommandContext, row: JsonObject): Pending {
  const segment = integer(row, 'segment', 1, 2);
  if (segment !== 2) {
    return fail('segment_state', 'Cancel the whole combination with cancelCombination for the first segment');
  }
  return cancelSecondSegment(view, cx, row);
}

export interface CombinationWorkCard {
  readonly id: string;
  readonly caseId: string;
  readonly status: CombinationStatus;
  readonly version: number;
  readonly createdAt: string;
  readonly nextAction: string;
  readonly deadline?: string;
  readonly overdue: boolean;
  readonly outstandingCount: number;
  readonly awaitingInspectionCount: number;
  readonly segments: readonly {
    readonly index: 1 | 2;
    readonly state: CombinationSegment['state'];
    readonly slotId: string;
    readonly startsAt?: string;
    readonly endsAt?: string;
    readonly specialist?: string;
    readonly mainSerial?: string;
  }[];
}

function nextActionFor(combo: CombinationRecord, at: string): {
  action: string; deadline?: string; overdue: boolean;
} {
  const [first, second] = combo.segments;
  const lines = allCustodyLines(combo);
  const outstanding = lines.filter(line => !line.returnedAt);
  const overdue = outstanding.some(line => {
    const receipt = combo.handoverReceipts.find(r => r.id === line.receipt);
    return receipt ? receipt.dueAt <= at : false;
  });
  const deadline = outstanding
    .map(line => combo.handoverReceipts.find(r => r.id === line.receipt)?.dueAt)
    .filter((value): value is string => Boolean(value))
    .sort()[0];
  let action = 'none';
  switch (combo.status) {
    case 'scheduled':
      action = 'fit-first-segment';
      break;
    case 'first-trial':
      if (first.state === 'fitted') {
        action = 'handover-first-main-and-attachment';
      } else if (first.state === 'handed-over') {
        action = 'receive-first-main-return';
      } else if (first.state === 'returned') {
        action = 'clear-first-main-return';
      }
      break;
    case 'second-scheduled':
      action = 'fit-second-segment';
      break;
    case 'blocked-attachment':
      action = 'confirm-replacement-attachment';
      break;
    case 'second-trial':
      if (second.state === 'fitted') {
        action = 'handover-second-main';
      } else if (second.state === 'handed-over') {
        action = 'receive-second-returns';
      } else if (second.state === 'returned') {
        action = 'clear-second-return';
      }
      break;
    case 'cancel-pending':
      action = 'close-out-remaining-custody';
      break;
    case 'failed':
      action = 'coordinate-replacement-trial';
      break;
    default:
      action = 'none';
  }
  return {action, deadline, overdue: overdue || (deadline !== undefined && deadline <= at)};
}

export function combinationWorkQueue(view: View, actor: Actor, at: string): CombinationWorkCard[] {
  const cards: CombinationWorkCard[] = [];
  for (const combo of view.combinations.values()) {
    if (combo.station !== actor.station || combo.status === 'completed' || combo.status === 'cancelled') {
      continue;
    }
    const card = combinationCard(view, combo, at);
    if (actor.role === 'assessor') {
      const mine = combo.segments.some(segment => {
        if (segment.state !== 'booked') {
          return false;
        }
        const slot = view.slots.get(segment.slotId);
        return slot?.specialist === actor.id;
      });
      if (!mine) {
        continue;
      }
    } else if (actor.role === 'dispatch') {
      const hasHandover = combo.segments.some(segment => segment.state === 'fitted');
      const hasOpenCustody = allCustodyLines(combo).some(line => !line.returnedAt);
      if (!hasHandover && !hasOpenCustody) {
        continue;
      }
    } else if (actor.role === 'stock') {
      const hasClearance = allCustodyLines(combo).some(line => line.returnedAt && !line.clearedAt);
      const inspectionAttachment = [...view.attachments.values()].some(att =>
        att.station === actor.station && att.status === 'inspection' &&
        (att.combinationId === combo.id || combo.handoverReceipts.some(r =>
          r.lines.some(l => l.itemId === att.id && l.returnedAt && !l.clearedAt))));
      if (!hasClearance && !inspectionAttachment) {
        continue;
      }
    }
    cards.push(card);
  }
  return cards.sort((left, right) =>
    Number(right.overdue) - Number(left.overdue) ||
    (left.deadline ?? '').localeCompare(right.deadline ?? '') ||
    left.createdAt.localeCompare(right.createdAt) ||
    natural.compare(left.id, right.id));
}

function combinationCard(view: View, combo: CombinationRecord, at: string): CombinationWorkCard {
  const next = nextActionFor(combo, at);
  const lines = allCustodyLines(combo);
  return {
    id: combo.id,
    caseId: combo.caseId,
    status: combo.status,
    version: combo.version,
    createdAt: combo.createdAt,
    nextAction: next.action,
    deadline: next.deadline,
    overdue: next.overdue,
    outstandingCount: lines.filter(line => !line.returnedAt).length,
    awaitingInspectionCount: lines.filter(line => line.returnedAt && !line.clearedAt).length,
    segments: combo.segments.map(segment => {
      const slot = view.slots.get(segment.slotId);
      const asset = view.assets.get(segment.mainAssetId);
      return {
        index: segment.index,
        state: segment.state,
        slotId: segment.slotId,
        startsAt: slot?.startsAt,
        endsAt: slot?.endsAt,
        specialist: slot?.specialist,
        mainSerial: asset?.serial,
      };
    }),
  };
}

export function combinationList(view: View, actor: Actor, at: string) {
  assertRole(actor, 'intake', 'assessor', 'stock', 'dispatch', 'supervisor');
  return [...view.combinations.values()]
    .filter(combo => combo.station === actor.station)
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt) || natural.compare(left.id, right.id))
    .map(combo => combinationCard(view, combo, at));
}

export function combinationDetail(view: View, actor: Actor, id: string, at: string) {
  const combo = combinationAt(view, id, actor);
  const family = view.cases.get(combo.caseId);
  const contact = actor.role === 'intake' || actor.role === 'dispatch';
  const attachment = view.attachments.get(combo.attachmentId);
  return {
    ...combinationCard(view, combo, at),
    applicantReference: combo.applicantReference,
    applicant: family ? {
      reference: family.applicant.reference,
      district: family.applicant.district,
      ...(contact ? {contactChannel: family.applicant.contactChannel} : {}),
    } : undefined,
    assessmentRevision: combo.assessmentRevision,
    createdBy: combo.createdBy,
    cancelReason: combo.cancelReason,
    attachment: attachment ? {
      id: attachment.id, serial: attachment.serial, label: attachment.label,
      fitsKinds: attachment.fitsKinds, status: attachment.status, version: attachment.version,
    } : undefined,
    segments: combo.segments.map(segment => {
      const asset = view.assets.get(segment.mainAssetId);
      const slot = view.slots.get(segment.slotId);
      return {
        ...segment,
        main: asset ? {
          id: asset.id, serial: asset.serial, kind: asset.kind, status: asset.status,
          version: asset.version, widthMm: asset.widthMm, loadKg: asset.loadKg, features: asset.features,
        } : undefined,
        appointment: slot ? {
          id: slot.id, startsAt: slot.startsAt, endsAt: slot.endsAt,
          specialist: slot.specialist, kinds: slot.kinds, status: slot.status, version: slot.version,
        } : undefined,
      };
    }),
    handoverReceipts: combo.handoverReceipts,
    returnReceipts: combo.returnReceipts,
    replacements: combo.replacements,
    custody: {
      outstanding: allCustodyLines(combo).filter(line => !line.returnedAt),
      awaitingInspection: allCustodyLines(combo).filter(line => line.returnedAt && !line.clearedAt),
      cleared: allCustodyLines(combo).filter(line => line.clearedAt),
    },
  };
}

export function combinationSummaryForCase(view: View, caseId: string) {
  const combo = activeCombinationForCase(view, caseId);
  return combo ? {id: combo.id, version: combo.version, status: combo.status} : undefined;
}

export function combinationRefForAsset(
  view: View,
  assetId: string,
): {combo: CombinationRecord; segment: CombinationSegment} | undefined {
  for (const combo of view.combinations.values()) {
    const segment = combo.segments.find(candidate => candidate.mainAssetId === assetId);
    if (segment) {
      return {combo, segment};
    }
  }
  return undefined;
}
