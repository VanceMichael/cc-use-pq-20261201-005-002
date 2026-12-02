export const equipmentKinds = ['walker', 'wheelchair', 'bathing-chair'] as const;
export const staffRoles = ['intake', 'assessor', 'stock', 'dispatch', 'supervisor'] as const;
export type EquipmentKind = typeof equipmentKinds[number];
export type StaffRole = typeof staffRoles[number];
export type CaseStatus =
  | 'open'
  | 'assessed'
  | 'reserved'
  | 'fitting'
  | 'on-loan'
  | 'returning'
  | 'closed'
  | 'cancelled';
export type AssetStatus =
  | 'available'
  | 'held'
  | 'on-loan'
  | 'inspection'
  | 'maintenance'
  | 'retired';
export type SlotStatus = 'available' | 'held' | 'used' | 'cancelled';
export type AttachmentStatus =
  | 'inspection'
  | 'available'
  | 'on-loan'
  | 'maintenance'
  | 'retired';
export type CombinationSegmentState =
  | 'booked'
  | 'fitted'
  | 'handed-over'
  | 'returned'
  | 'cleared'
  | 'failed'
  | 'cancelled';
export type CombinationStatus =
  | 'scheduled'
  | 'first-trial'
  | 'second-scheduled'
  | 'blocked-attachment'
  | 'second-trial'
  | 'completed'
  | 'cancel-pending'
  | 'cancelled'
  | 'failed';

export interface Actor {
  readonly id: string;
  readonly role: StaffRole;
  readonly station: string;
}

export interface Applicant {
  readonly reference: string;
  readonly contactChannel: string;
  readonly district: string;
}

export interface FitProfile {
  readonly kind: EquipmentKind;
  readonly minWidthMm: number;
  readonly maxWidthMm: number;
  readonly loadKg: number;
  readonly requiredFeatures: readonly string[];
}

export interface Assessment extends FitProfile {
  readonly at: string;
  readonly assessor: string;
  readonly revision: number;
  readonly evidence: string;
}

export interface Hold {
  readonly assetId: string;
  readonly slotId: string;
  readonly assessmentRevision: number;
  readonly expiresAt: string;
  readonly madeAt: string;
}

export interface Fitting {
  readonly assessor: string;
  readonly at: string;
  readonly satisfactory: boolean;
  readonly evidence: string;
}

export interface Handover {
  readonly officer: string;
  readonly at: string;
  readonly dueAt: string;
  readonly receipt: string;
}

export interface ReturnReceipt {
  readonly at: string;
  readonly officer: string;
  readonly receipt: string;
  readonly condition: 'clear' | 'damaged' | 'unknown';
}

export interface Withdrawal {
  readonly code: string;
  readonly note: string;
  readonly issuedAt: string;
  readonly requestedBy: string;
}

export interface CaseRecord {
  readonly id: string;
  readonly applicant: Applicant;
  readonly station: string;
  readonly requestedKind: EquipmentKind;
  readonly openedAt: string;
  readonly targetAt: string;
  readonly priority: 'routine' | 'urgent';
  readonly status: CaseStatus;
  readonly version: number;
  readonly assessment?: Assessment;
  readonly hold?: Hold;
  readonly fitting?: Fitting;
  readonly handover?: Handover;
  readonly returnReceipt?: ReturnReceipt;
  readonly closedAt?: string;
  readonly closeReason?: string;
  readonly combinationId?: string;
}

export interface Asset {
  readonly id: string;
  readonly station: string;
  readonly kind: EquipmentKind;
  readonly serial: string;
  readonly widthMm: number;
  readonly loadKg: number;
  readonly features: readonly string[];
  readonly version: number;
  readonly status: AssetStatus;
  readonly caseId?: string;
  readonly inspectedAt?: string;
  readonly inspectionNote?: string;
  readonly availableSince?: string;
  readonly withdrawal?: Withdrawal;
}

export interface Slot {
  readonly id: string;
  readonly station: string;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly specialist: string;
  readonly kinds: readonly EquipmentKind[];
  readonly version: number;
  readonly status: SlotStatus;
  readonly caseId?: string;
}

export interface Attachment {
  readonly id: string;
  readonly station: string;
  /** Independent physical number of the accessory. */
  readonly serial: string;
  readonly label?: string;
  /** Main-equipment kinds this accessory can be mounted on. */
  readonly fitsKinds: readonly EquipmentKind[];
  readonly version: number;
  readonly status: AttachmentStatus;
  readonly combinationId?: string;
  readonly caseId?: string;
  /** Handover receipt that currently has this attachment out. */
  readonly receipt?: string;
  readonly inspectedAt?: string;
  readonly inspectionNote?: string;
  readonly availableSince?: string;
}

export interface CombinationSegment {
  readonly index: 1 | 2;
  readonly mainAssetId: string;
  readonly slotId: string;
  readonly assessmentRevision: number;
  readonly expiresAt: string;
  readonly state: CombinationSegmentState;
  readonly fitting?: Fitting;
  readonly handoverReceipt?: string;
  readonly handoverAt?: string;
  readonly dueAt?: string;
  readonly returnReceipt?: string;
  readonly returnedAt?: string;
  readonly returnCondition?: ReturnReceipt['condition'];
  readonly clearedAt?: string;
  readonly clearPassed?: boolean;
  readonly cancelReason?: string;
}

/** One physical item recorded on a multi-item handover receipt. */
export interface CustodyLine {
  readonly itemType: 'main' | 'attachment';
  readonly itemId: string;
  readonly serial: string;
  readonly handedOverAt: string;
  readonly receipt: string;
  readonly returnedAt?: string;
  readonly returnReceipt?: string;
  readonly condition?: ReturnReceipt['condition'];
  readonly clearedAt?: string;
  readonly clearPassed?: boolean;
  readonly clearanceNote?: string;
}

export interface HandoverReceiptRecord {
  readonly id: string;
  readonly at: string;
  readonly officer: string;
  readonly segment: 1 | 2;
  readonly dueAt: string;
  readonly lines: readonly CustodyLine[];
}

export interface CombinationReturnReceipt {
  readonly id: string;
  readonly at: string;
  readonly officer: string;
  readonly segment?: 1 | 2;
  readonly itemType: 'main' | 'attachment';
  readonly itemId: string;
  readonly serial: string;
  readonly condition: ReturnReceipt['condition'];
}

export interface AttachmentReplacement {
  readonly fromAttachmentId: string;
  readonly toAttachmentId: string;
  readonly at: string;
  readonly officer: string;
  readonly reason?: string;
}

export interface CombinationRecord {
  readonly id: string;
  readonly station: string;
  readonly caseId: string;
  readonly applicantReference: string;
  readonly assessmentRevision: number;
  readonly version: number;
  readonly status: CombinationStatus;
  readonly createdAt: string;
  readonly createdBy: string;
  readonly segments: readonly [CombinationSegment, CombinationSegment];
  /** Attachment currently assigned to the combination (may be replaced). */
  readonly attachmentId: string;
  readonly attachmentVersion: number;
  readonly handoverReceipts: readonly HandoverReceiptRecord[];
  readonly returnReceipts: readonly CombinationReturnReceipt[];
  readonly replacements: readonly AttachmentReplacement[];
  readonly cancelReason?: string;
  readonly closedAt?: string;
}

export interface EventMeta {
  readonly caseId?: string;
  readonly assetId?: string;
  readonly slotId?: string;
  readonly combinationId?: string;
  readonly attachmentId?: string;
  readonly segment?: number;
  readonly reason?: string;
}

export interface Audit {
  readonly action: string;
  readonly actor: string;
  readonly station: string;
  readonly at: string;
  readonly metadata: EventMeta;
}

export type Change =
  | {readonly kind: 'case'; readonly value: CaseRecord}
  | {readonly kind: 'asset'; readonly value: Asset}
  | {readonly kind: 'slot'; readonly value: Slot}
  | {readonly kind: 'attachment'; readonly value: Attachment}
  | {readonly kind: 'combination'; readonly value: CombinationRecord};

export interface ChangeSet {
  readonly changes: readonly Change[];
  readonly audits: readonly Audit[];
}

export interface Result {
  readonly id: string;
  readonly version: number;
  readonly status: string;
}

export interface CommandContext {
  readonly actor: Actor;
  readonly now: string;
}

export type JsonObject = Record<string, unknown>;

export class DeskError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number = 409,
  ) {
    super(message);
  }
}

export function fail(code: string, message: string, status = 409): never {
  throw new DeskError(code, message, status);
}

export function object(input: unknown): JsonObject {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return fail('invalid_body', 'Expected a JSON object', 400);
  }
  return input as JsonObject;
}

export function text(row: JsonObject, field: string, max = 200): string {
  const value = row[field];
  if (typeof value !== 'string' || value.trim() !== value || !value || value.length > max) {
    return fail('invalid_field', 'Invalid text in ' + field, 400);
  }
  if (/\p{Cc}/u.test(value)) {
    return fail('invalid_field', 'Control characters in ' + field, 400);
  }
  return value;
}

export function key(row: JsonObject, field: string): string {
  const value = text(row, field, 72);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(value)) {
    return fail('invalid_field', 'Invalid identifier in ' + field, 400);
  }
  return value;
}

export function integer(row: JsonObject, field: string, min: number, max: number): number {
  const value = row[field];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    return fail('invalid_field', 'Invalid number in ' + field, 400);
  }
  return value;
}

export function choice<const T extends string>(
  row: JsonObject,
  field: string,
  choices: readonly T[],
): T {
  const value = row[field];
  const match = choices.find(candidate => candidate === value);
  return match ?? fail('invalid_field', 'Unsupported value in ' + field, 400);
}

export function boolean(row: JsonObject, field: string): boolean {
  const value = row[field];
  if (typeof value !== 'boolean') {
    return fail('invalid_field', 'Invalid boolean in ' + field, 400);
  }
  return value;
}

export function keys(row: JsonObject, field: string, maximum = 20): string[] {
  const value = row[field];
  if (!Array.isArray(value) || value.length > maximum) {
    return fail('invalid_field', 'Invalid identifier list in ' + field, 400);
  }
  const result = value.map(item => key({item}, 'item'));
  if (new Set(result).size !== result.length) {
    return fail('invalid_field', 'Repeated identifier in ' + field, 400);
  }
  return result;
}

export function equipmentKind(row: JsonObject, field = 'kind'): EquipmentKind {
  return choice(row, field, equipmentKinds);
}

export function instant(row: JsonObject, field: string): string {
  const value = text(row, field, 28);
  const time = new Date(value);
  if (!Number.isFinite(time.getTime()) || time.toISOString() !== value) {
    return fail('invalid_field', 'Use a UTC ISO timestamp in ' + field, 400);
  }
  return value;
}

export function addMinutes(at: string, minutes: number): string {
  return new Date(Date.parse(at) + minutes * 60_000).toISOString();
}

export function assertRole(actor: Actor, ...roles: readonly StaffRole[]): void {
  if (!roles.includes(actor.role)) {
    fail('forbidden', 'This role cannot perform this operation', 403);
  }
}

export function assertStation(actor: Actor, station: string): void {
  if (actor.station !== station) {
    fail('not_found', 'Record does not exist at this station', 404);
  }
}

export function assertVersion(row: {version: number}, expected: number): void {
  if (row.version !== expected) {
    fail('stale_version', 'Read the latest record before retrying');
  }
}

export function assertFuture(date: string, now: string, field: string): void {
  if (date <= now) {
    fail('invalid_time', field + ' must be in the future', 422);
  }
}

export function present<T>(value: T | undefined, label: string): T {
  return value ?? fail('not_found', label + ' was not found', 404);
}
