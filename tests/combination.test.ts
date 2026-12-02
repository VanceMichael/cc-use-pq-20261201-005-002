import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import type {TestContext} from 'node:test';
import {DeskError} from '../src/contracts.js';
import type {Actor, Result, StaffRole} from '../src/contracts.js';
import {custodyDesk, receiptLookup} from '../src/custody.js';
import {
  assertFamilyAttachmentClear, combinationPlan, combinationWorkQueue,
} from '../src/combination.js';
import {execute} from '../src/station.js';
import {JournalStore} from '../src/state.js';

const t0 = '2026-10-01T08:00:00.000Z';
const d1Start = '2026-10-05T09:00:00.000Z';
const d1End = '2026-10-05T09:30:00.000Z';
const d2Start = '2026-10-12T09:00:00.000Z';
const d2End = '2026-10-12T09:30:00.000Z';
const target = '2026-10-20T12:00:00.000Z';
const due1 = '2026-10-20T00:00:00.000Z';
const due2 = '2026-10-27T00:00:00.000Z';
const profile = {
  kind: 'walker' as const,
  minWidthMm: 450,
  maxWidthMm: 520,
  requiredFeatures: ['brake'],
  loadKg: 100,
};

function actor(role: StaffRole, station = 'east', id = role as string): Actor {
  return {role, id, station};
}

function rejects(command: () => unknown, code: string, status?: number): void {
  assert.throws(command, value => value instanceof DeskError &&
    value.code === code && (status === undefined || value.status === status),
    'expected ' + code);
}

interface Env {
  store: JournalStore;
  path: string;
  at: (value: string) => void;
  now: () => string;
  command: (role: StaffRole | Actor, action: string, input: Record<string, unknown>) => Result;
  view: () => ReturnType<JournalStore['read']>;
  versions: {
    case: (id?: string) => number;
    asset: (id: string) => number;
    slot: (id: string) => number;
    attachment: (id: string) => number;
    combo: (id: string) => number;
  };
}

function environment(t: TestContext): Env {
  const folder = mkdtempSync(join(tmpdir(), 'combo-test-'));
  const path = join(folder, 'journal.json');
  const store = new JournalStore(path);
  let counter = 0;
  let clock = t0;
  t.after(() => {
    store.close();
    rmSync(folder, {recursive: true, force: true});
  });
  function command(role: StaffRole | Actor, action: string, input: Record<string, unknown>) {
    const caller = typeof role === 'string' ? actor(role) : role;
    return execute(store, caller, clock, action, {requestId: 'q' + (++counter), ...input});
  }
  return {
    store,
    path,
    at: value => { clock = value; },
    now: () => clock,
    command,
    view: () => store.read(),
    versions: {
      case: (id = 'case-1') => store.read().cases.get(id)?.version ?? 0,
      asset: id => store.read().assets.get(id)?.version ?? 0,
      slot: id => store.read().slots.get(id)?.version ?? 0,
      attachment: id => store.read().attachments.get(id)?.version ?? 0,
      combo: id => store.read().combinations.get(id)?.version ?? 0,
    },
  };
}

/** Register and clear two matching main devices, one shared attachment and two dated slots. */
function seedStation(f: Env, options: {
  caseId?: string; reference?: string; slot1?: string; slot2?: string;
  asset1?: string; asset2?: string; attachment?: string; registerAttachment?: boolean;
  targetDate?: string;
  date1?: [string, string]; date2?: [string, string];
} = {}) {
  const caseId = options.caseId ?? 'case-1';
  const reference = options.reference ?? 'family-1';
  const slot1 = options.slot1 ?? 'slot-d1';
  const slot2 = options.slot2 ?? 'slot-d2';
  const asset1 = options.asset1 ?? 'walker-a';
  const asset2 = options.asset2 ?? 'walker-b';
  const attachment = options.attachment ?? 'acc-1';
  const registerAttachment = options.registerAttachment ?? true;
  const targetDate = options.targetDate ?? target;
  const [s1Start, s1End] = options.date1 ?? [d1Start, d1End];
  const [s2Start, s2End] = options.date2 ?? [d2Start, d2End];

  f.command('stock', 'registerAsset', {
    id: asset1, serial: 'sn-' + asset1, kind: 'walker', widthMm: 500,
    loadKg: 190, features: ['brake'],
  });
  f.command('stock', 'inspect', {assetId: asset1, assetVersion: 1, passed: true, note: 'Checked'});
  f.command('stock', 'registerAsset', {
    id: asset2, serial: 'sn-' + asset2, kind: 'walker', widthMm: 515,
    loadKg: 190, features: ['brake'],
  });
  f.command('stock', 'inspect', {assetId: asset2, assetVersion: 1, passed: true, note: 'Checked'});
  if (registerAttachment) {
    f.command('stock', 'registerAttachment', {
      id: attachment, serial: 'sn-' + attachment, label: 'Universal mounting strap',
      fitsKinds: ['walker'],
    });
    f.command('stock', 'inspectAttachment', {
      attachmentId: attachment, attachmentVersion: 1, passed: true, note: 'Mounts on both frames',
    });
  }
  f.command('supervisor', 'addSlot', {
    id: slot1, specialist: 'assessor', kinds: ['walker'], startsAt: s1Start, endsAt: s1End,
  });
  f.command('supervisor', 'addSlot', {
    id: slot2, specialist: 'assessor', kinds: ['walker'], startsAt: s2Start, endsAt: s2End,
  });
  f.command('intake', 'openCase', {
    id: caseId,
    applicant: {reference, contactChannel: 'station desk', district: 'river'},
    requestedKind: 'walker', priority: 'urgent', targetAt: targetDate,
  });
  f.command('assessor', 'assess', {caseId, caseVersion: 1, profile, evidence: 'Latest measurement at the desk'});
  return {caseId, reference, slot1, slot2, asset1, asset2, attachment};
}

function bookCombination(f: Env, seed: ReturnType<typeof seedStation>, comboId = 'combo-1', extra: Record<string, unknown> = {}) {
  return f.command('intake', 'reserveCombination', {
    combinationId: comboId,
    caseId: seed.caseId,
    caseVersion: f.versions.case(seed.caseId),
    attachmentId: seed.attachment,
    attachmentVersion: f.versions.attachment(seed.attachment),
    segments: [
      {
        index: 1, assetId: seed.asset1, assetVersion: f.versions.asset(seed.asset1),
        slotId: seed.slot1, slotVersion: f.versions.slot(seed.slot1),
      },
      {
        index: 2, assetId: seed.asset2, assetVersion: f.versions.asset(seed.asset2),
        slotId: seed.slot2, slotVersion: f.versions.slot(seed.slot2),
      },
    ],
    ...extra,
  });
}

function completeFirstSegment(f: Env, seed: ReturnType<typeof seedStation>, comboId: string, receipt = 'combo-d1') {
  f.at(d1Start);
  f.command('assessor', 'fitCombination', {
    combinationId: comboId, combinationVersion: f.versions.combo(comboId),
    segment: 1, satisfactory: true, evidence: 'First frame fits and is accepted',
  });
  f.at('2026-10-05T09:05:00.000Z');
  f.command('dispatch', 'handoverCombination', {
    combinationId: comboId, combinationVersion: f.versions.combo(comboId),
    segment: 1, receipt, dueAt: due1,
    items: [
      {itemType: 'main', itemId: seed.asset1, serial: 'sn-' + seed.asset1},
      {itemType: 'attachment', itemId: seed.attachment, serial: 'sn-' + seed.attachment},
    ],
  });
}

function returnAndClearFirstMain(f: Env, seed: ReturnType<typeof seedStation>, comboId: string, receipt = 'combo-ret-a') {
  f.at('2026-10-06T09:00:00.000Z');
  f.command('dispatch', 'acceptCombinationReturn', {
    combinationId: comboId, combinationVersion: f.versions.combo(comboId),
    itemType: 'main', segment: 1, serial: 'sn-' + seed.asset1,
    receipt, condition: 'clear',
  });
  f.command('stock', 'clearCombinationReturn', {
    combinationId: comboId, combinationVersion: f.versions.combo(comboId),
    itemType: 'main', segment: 1, passed: true, note: 'Frame and brakes checked',
  });
}

test('combination plan pairs the latest assessment with two dated segments and a shared attachment', t => {
  const f = environment(t);
  const seed = seedStation(f);
  const before = f.view().sequence;
  const plan = combinationPlan(f.view(), actor('intake'), seed.caseId, t0, 12);
  assert.equal(plan.assessmentRevision, 1);
  assert.equal(plan.candidates.length, 2);
  const ordered = plan.candidates.find(c => c.segment1.assetId === seed.asset1 && c.segment2.assetId === seed.asset2);
  assert.ok(ordered, 'expected the a-then-b pairing');
  assert.equal(ordered?.segment1.assetVersion, 2);
  assert.equal(ordered?.segment1.slotVersion, 1);
  assert.equal(ordered?.segment2.assetVersion, 2);
  assert.equal(ordered?.attachmentId, seed.attachment);
  assert.equal(ordered?.attachmentVersion, 2);
  assert.equal(ordered?.spanStart, d1Start);
  assert.equal(ordered?.spanEnd, d2End);
  const reversed = plan.candidates.find(c => c.segment1.assetId === seed.asset2);
  assert.ok(reversed);
  assert.equal(f.view().sequence, before, 'planning must not write');
  const limited = combinationPlan(f.view(), actor('intake'), seed.caseId, t0, 1);
  assert.equal(limited.candidates.length, 1);
  assert.equal(limited.truncated, true);
  rejects(() => combinationPlan(f.view(), actor('stock'), seed.caseId, t0, 1), 'forbidden', 403);

  f.command('intake', 'openCase', {
    id: 'open-only', applicant: {reference: 'ref-open', contactChannel: 'desk', district: 'river'},
    requestedKind: 'walker', priority: 'routine', targetAt: target,
  });
  rejects(() => combinationPlan(f.view(), actor('intake'), 'open-only', t0, 1), 'case_state');
});

test('reserveCombination locks two distinct mains, two ordered slots and records the family link', t => {
  const f = environment(t);
  const seed = seedStation(f);
  const result = bookCombination(f, seed);
  assert.equal(result.status, 'scheduled');
  const view = f.view();
  const combo = view.combinations.get('combo-1');
  assert.ok(combo);
  assert.equal(combo?.segments[0]?.state, 'booked');
  assert.equal(combo?.segments[1]?.state, 'booked');
  assert.equal(view.cases.get(seed.caseId)?.combinationId, 'combo-1');
  assert.equal(view.assets.get(seed.asset1)?.status, 'held');
  assert.equal(view.assets.get(seed.asset2)?.status, 'held');
  assert.equal(view.assets.get(seed.asset1)?.caseId, seed.caseId);
  assert.equal(view.slots.get(seed.slot1)?.status, 'held');
  assert.equal(view.slots.get(seed.slot2)?.caseId, seed.caseId);
  // The attachment is scheduled by interval, not locked as a held asset at booking.
  assert.equal(view.attachments.get(seed.attachment)?.status, 'available');

  rejects(() => bookCombination(f, seed, 'combo-dup'), 'combination_exists');
  rejects(() => f.command('stock', 'reserveCombination', {
    combinationId: 'combo-other', caseId: seed.caseId, caseVersion: f.versions.case(),
    attachmentId: seed.attachment, attachmentVersion: f.versions.attachment(seed.attachment),
    segments: [],
  }), 'forbidden', 403);
  rejects(() => f.command('intake', 'reserveCombination', {
    combinationId: 'combo-stale', caseId: seed.caseId, caseVersion: 1,
    attachmentId: seed.attachment, attachmentVersion: 2, segments: [],
  }), 'stale_version');
});

test('the same attachment is rejected for overlapping households but allowed on non-overlapping dates', t => {
  const f = environment(t);
  const a = seedStation(f, {
    caseId: 'case-a', reference: 'family-a', slot1: 'sa1', slot2: 'sa2',
    asset1: 'a1', asset2: 'a2', attachment: 'acc-shared',
    date1: [d1Start, d1End], date2: [d2Start, d2End],
  });
  assert.equal(bookCombination(f, a, 'combo-a').status, 'scheduled');

  const b = seedStation(f, {
    caseId: 'case-b', reference: 'family-b', slot1: 'sb1', slot2: 'sb2',
    asset1: 'b1', asset2: 'b2', attachment: 'acc-shared', registerAttachment: false,
    date1: ['2026-10-08T09:00:00.000Z', '2026-10-08T09:30:00.000Z'],
    date2: ['2026-10-15T09:00:00.000Z', '2026-10-15T09:30:00.000Z'],
  });
  const sequenceBefore = f.view().sequence;
  rejects(() => bookCombination(f, b, 'combo-b'), 'attachment_overlap', 409);
  assert.equal(f.view().sequence, sequenceBefore);
  assert.equal(f.view().combinations.has('combo-b'), false);
  const planB = combinationPlan(f.view(), actor('intake'), 'case-b', t0, 50);
  assert.ok(!planB.candidates.some(c => c.attachmentId === 'acc-shared'));
  assert.ok((planB.issues['attachment:overlap'] ?? 0) >= 1);

  const c = seedStation(f, {
    caseId: 'case-c', reference: 'family-c', slot1: 'sc1', slot2: 'sc2',
    asset1: 'c1', asset2: 'c2', attachment: 'acc-shared', registerAttachment: false,
    targetDate: '2026-11-05T12:00:00.000Z',
    date1: ['2026-10-19T09:00:00.000Z', '2026-10-19T09:30:00.000Z'],
    date2: ['2026-10-26T09:00:00.000Z', '2026-10-26T09:30:00.000Z'],
  });
  assert.equal(bookCombination(f, c, 'combo-c').status, 'scheduled');
});

test('full two-segment journey records multi-item receipts and tracks every unreturned line', t => {
  const f = environment(t);
  const seed = seedStation(f);
  bookCombination(f, seed);
  completeFirstSegment(f, seed, 'combo-1');

  const receipt1 = receiptLookup(f.view(), actor('dispatch'), 'combo-d1') as Record<string, unknown>;
  assert.equal(receipt1.receiptKind, 'combination-handover');
  assert.equal(receipt1.combinationId, 'combo-1');
  assert.deepEqual((receipt1.lines as {serial: string}[]).map(line => line.serial),
    ['sn-walker-a', 'sn-acc-1']);
  assert.deepEqual((receipt1.outstanding as {serial: string}[]).map(line => line.serial),
    ['sn-walker-a', 'sn-acc-1']);

  let desk = custodyDesk(f.view(), actor('dispatch'), '2026-10-05T12:00:00.000Z');
  assert.equal(desk.combinationOutstanding, 2);
  const stockDesk = custodyDesk(f.view(), actor('stock'), '2026-10-05T12:00:00.000Z');
  assert.equal(stockDesk.combinationItems.length, 0, 'nothing returned yet for stock');

  // A receipt number can never be reused, even on a different custody operation.
  rejects(() => f.command('dispatch', 'acceptCombinationReturn', {
    combinationId: 'combo-1', combinationVersion: f.versions.combo('combo-1'),
    itemType: 'main', segment: 1, serial: 'sn-' + seed.asset1,
    receipt: 'combo-d1', condition: 'clear',
  }), 'receipt_exists');

  returnAndClearFirstMain(f, seed, 'combo-1');

  const receipt1AfterA = receiptLookup(f.view(), actor('dispatch'), 'combo-d1') as {
    outstanding: {serial: string}[]; lines: {returnedAt?: string}[];
  };
  assert.deepEqual(receipt1AfterA.outstanding.map(line => line.serial), ['sn-acc-1']);
  const returnA = receiptLookup(f.view(), actor('stock'), 'combo-ret-a') as {
    receiptKind: string; itemType: string; serial: string; handoverReceipt: string;
  };
  assert.equal(returnA.receiptKind, 'combination-return');
  assert.equal(returnA.itemType, 'main');
  assert.equal(returnA.handoverReceipt, 'combo-d1');
  desk = custodyDesk(f.view(), actor('stock'), '2026-10-06T10:00:00.000Z');
  assert.equal(desk.combinationAwaitingInspection, 0, 'main A already cleared');

  // Second segment: fitting then handover of only the second main; the attachment is verified
  // as the same item already loaned to this family under receipt combo-d1.
  f.at(d2Start);
  f.command('assessor', 'fitCombination', {
    combinationId: 'combo-1', combinationVersion: f.versions.combo('combo-1'),
    segment: 2, satisfactory: true, evidence: 'Second frame preferred',
  });
  f.at('2026-10-12T09:05:00.000Z');
  rejects(() => f.command('dispatch', 'handoverCombination', {
    combinationId: 'combo-1', combinationVersion: f.versions.combo('combo-1'),
    segment: 2, receipt: 'combo-d2-bad', dueAt: due2,
    attachmentId: 'acc-other', attachmentSerial: 'sn-acc-1',
    items: [{itemType: 'main', itemId: seed.asset2, serial: 'sn-' + seed.asset2}],
  }), 'attachment_mismatch');
  rejects(() => f.command('dispatch', 'handoverCombination', {
    combinationId: 'combo-1', combinationVersion: f.versions.combo('combo-1'),
    segment: 2, receipt: 'combo-d2-dup', dueAt: due2,
    items: [
      {itemType: 'main', itemId: seed.asset2, serial: 'sn-' + seed.asset2},
      {itemType: 'attachment', itemId: seed.attachment, serial: 'sn-' + seed.attachment},
    ],
  }), 'attachment_already_on_loan');
  f.command('dispatch', 'handoverCombination', {
    combinationId: 'combo-1', combinationVersion: f.versions.combo('combo-1'),
    segment: 2, receipt: 'combo-d2', dueAt: due2,
    attachmentId: seed.attachment, attachmentSerial: 'sn-' + seed.attachment,
    items: [{itemType: 'main', itemId: seed.asset2, serial: 'sn-' + seed.asset2}],
  });
  const receipt2 = receiptLookup(f.view(), actor('dispatch'), 'combo-d2') as {
    lines: {serial: string; itemType: string}[]; outstanding: {serial: string}[];
  };
  assert.deepEqual(receipt2.lines.map(line => [line.itemType, line.serial]), [['main', 'sn-walker-b']]);
  assert.deepEqual(receipt2.outstanding.map(line => line.serial), ['sn-walker-b']);
  assert.equal(f.view().attachments.get(seed.attachment)?.status, 'on-loan');

  // Final collection: second main and the attachment come back together (separate receipts).
  f.at('2026-10-13T09:00:00.000Z');
  f.command('dispatch', 'acceptCombinationReturn', {
    combinationId: 'combo-1', combinationVersion: f.versions.combo('combo-1'),
    itemType: 'main', segment: 2, serial: 'sn-' + seed.asset2,
    receipt: 'combo-ret-b', condition: 'clear',
  });
  f.command('dispatch', 'acceptCombinationReturn', {
    combinationId: 'combo-1', combinationVersion: f.versions.combo('combo-1'),
    itemType: 'attachment', attachmentId: seed.attachment, serial: 'sn-' + seed.attachment,
    receipt: 'combo-ret-x', condition: 'clear',
  });
  f.command('stock', 'clearCombinationReturn', {
    combinationId: 'combo-1', combinationVersion: f.versions.combo('combo-1'),
    itemType: 'main', segment: 2, passed: true, note: 'Second frame checked',
  });
  const lastClearVersion = f.versions.combo('combo-1');
  f.command('stock', 'clearCombinationReturn', {
    combinationId: 'combo-1', combinationVersion: lastClearVersion,
    itemType: 'attachment', attachmentId: seed.attachment, passed: true, note: 'Strap and mount checked',
  });
  const view = f.view();
  assert.equal(view.combinations.get('combo-1')?.status, 'completed');
  assert.equal(view.cases.get(seed.caseId)?.status, 'closed');
  assert.equal(view.cases.get(seed.caseId)?.closeReason, 'combination-completed');
  assert.equal(view.assets.get(seed.asset1)?.status, 'available');
  assert.equal(view.assets.get(seed.asset2)?.status, 'available');
  assert.equal(view.attachments.get(seed.attachment)?.status, 'available');
  const finalDesk = custodyDesk(view, actor('dispatch'), '2026-10-14T09:00:00.000Z');
  assert.equal(finalDesk.combinationOutstanding, 0);
  assert.equal(receiptLookup(view, actor('supervisor'), 'combo-ret-x').receiptKind, 'combination-return');

  // Clearing twice with the same version is a stale write, not a second clearance.
  rejects(() => f.command('stock', 'clearCombinationReturn', {
    combinationId: 'combo-1', combinationVersion: lastClearVersion,
    itemType: 'attachment', attachmentId: seed.attachment, passed: true, note: 'again',
  }), 'stale_version');
});

test('cancelling the second segment unlocks its main and slot; the home attachment must be returned and cleared before rebooking', t => {
  const f = environment(t);
  const seed = seedStation(f);
  bookCombination(f, seed, 'combo-c');
  completeFirstSegment(f, seed, 'combo-c');
  returnAndClearFirstMain(f, seed, 'combo-c', 'c-ret-a');

  f.at('2026-10-07T08:30:00.000Z');
  f.command('intake', 'cancelSecondSegment', {
    combinationId: 'combo-c', combinationVersion: f.versions.combo('combo-c'),
    reason: 'Family prefers the first device',
  });
  const viewAfterCancel = f.view();
  const combo = viewAfterCancel.combinations.get('combo-c');
  assert.equal(combo?.status, 'cancel-pending');
  assert.equal(combo?.segments[1]?.state, 'cancelled');
  assert.equal(viewAfterCancel.assets.get(seed.asset2)?.status, 'available');
  assert.equal(viewAfterCancel.assets.get(seed.asset2)?.caseId, undefined);
  assert.equal(viewAfterCancel.slots.get(seed.slot2)?.status, 'available');
  assert.equal(viewAfterCancel.slots.get(seed.slot2)?.caseId, undefined);
  const desk = combinationWorkQueue(viewAfterCancel, actor('intake'), f.now());
  assert.equal(desk.find(card => card.id === 'combo-c')?.nextAction, 'close-out-remaining-custody');

  // The attachment is still at home on a valid receipt: re-booking is blocked.
  rejects(() => assertFamilyAttachmentClear(f.view(), 'east', seed.reference), 'attachment_outstanding');
  rejects(() => f.command('intake', 'reserve', {
    caseId: seed.caseId, caseVersion: f.versions.case(seed.caseId),
    assetId: seed.asset2, assetVersion: f.versions.asset(seed.asset2),
    slotId: seed.slot2, slotVersion: f.versions.slot(seed.slot2),
  }), 'combination_active');

  f.at('2026-10-08T09:00:00.000Z');
  f.command('dispatch', 'acceptCombinationReturn', {
    combinationId: 'combo-c', combinationVersion: f.versions.combo('combo-c'),
    itemType: 'attachment', attachmentId: seed.attachment, serial: 'sn-' + seed.attachment,
    receipt: 'c-ret-x', condition: 'clear',
  });
  // Returned but not inspected: the gate still holds.
  rejects(() => assertFamilyAttachmentClear(f.view(), 'east', seed.reference), 'attachment_outstanding');
  f.command('stock', 'clearCombinationReturn', {
    combinationId: 'combo-c', combinationVersion: f.versions.combo('combo-c'),
    itemType: 'attachment', attachmentId: seed.attachment, passed: true, note: 'Returned intact',
  });
  const settled = f.view();
  assert.equal(settled.combinations.get('combo-c')?.status, 'cancelled');
  assert.equal(settled.cases.get(seed.caseId)?.status, 'assessed');
  assert.equal(settled.cases.get(seed.caseId)?.combinationId, undefined);
  assert.doesNotThrow(() => assertFamilyAttachmentClear(settled, 'east', seed.reference));

  // The family can now book a fresh single-device loan on the same assessed case.
  f.command('stock', 'registerAsset', {
    id: 'walker-c', serial: 'sn-walker-c', kind: 'walker', widthMm: 480,
    loadKg: 120, features: ['brake'],
  });
  f.command('stock', 'inspect', {assetId: 'walker-c', assetVersion: 1, passed: true, note: 'Ready'});
  f.command('supervisor', 'addSlot', {
    id: 'slot-rebook', specialist: 'assessor', kinds: ['walker'],
    startsAt: '2026-10-15T09:00:00.000Z', endsAt: '2026-10-15T09:30:00.000Z',
  });
  const rebook = f.command('intake', 'reserve', {
    caseId: seed.caseId, caseVersion: f.versions.case(seed.caseId),
    assetId: 'walker-c', assetVersion: f.versions.asset('walker-c'),
    slotId: 'slot-rebook', slotVersion: 1,
  });
  assert.equal(rebook.status, 'reserved');
});

test('a damaged early attachment return keeps the second appointment but blocks handover until a confirmed compatible replacement exists', t => {
  const f = environment(t);
  const seed = seedStation(f);
  bookCombination(f, seed, 'combo-e');
  completeFirstSegment(f, seed, 'combo-e', 'e-d1');
  returnAndClearFirstMain(f, seed, 'combo-e', 'e-ret-a');

  // Attachment comes back damaged before the second segment.
  f.at('2026-10-07T09:00:00.000Z');
  f.command('dispatch', 'acceptCombinationReturn', {
    combinationId: 'combo-e', combinationVersion: f.versions.combo('combo-e'),
    itemType: 'attachment', attachmentId: seed.attachment, serial: 'sn-' + seed.attachment,
    receipt: 'e-ret-x', condition: 'damaged',
  });
  f.command('stock', 'clearCombinationReturn', {
    combinationId: 'combo-e', combinationVersion: f.versions.combo('combo-e'),
    itemType: 'attachment', attachmentId: seed.attachment, passed: false, note: 'Mount bracket cracked',
  });
  assert.equal(f.view().combinations.get('combo-e')?.status, 'blocked-attachment');
  assert.equal(f.view().attachments.get(seed.attachment)?.status, 'maintenance');

  // The second fitting itself can still be recorded; only the old-appointment handover is blocked.
  f.at(d2Start);
  f.command('assessor', 'fitCombination', {
    combinationId: 'combo-e', combinationVersion: f.versions.combo('combo-e'),
    segment: 2, satisfactory: true, evidence: 'Second device fits',
  });
  f.at('2026-10-12T09:05:00.000Z');
  rejects(() => f.command('dispatch', 'handoverCombination', {
    combinationId: 'combo-e', combinationVersion: f.versions.combo('combo-e'),
    segment: 2, receipt: 'e-d2-old', dueAt: due2,
    items: [{itemType: 'main', itemId: seed.asset2, serial: 'sn-' + seed.asset2}],
  }), 'attachment_replacement_required', 409);

  // An incompatible replacement cannot be confirmed.
  f.command('stock', 'registerAttachment', {
    id: 'acc-bad', serial: 'sn-acc-bad', fitsKinds: ['wheelchair'],
  });
  f.command('stock', 'inspectAttachment', {
    attachmentId: 'acc-bad', attachmentVersion: 1, passed: true, note: 'Different mount pattern',
  });
  rejects(() => f.command('intake', 'replaceCombinationAttachment', {
    combinationId: 'combo-e', combinationVersion: f.versions.combo('combo-e'),
    attachmentId: 'acc-bad', attachmentVersion: 2,
  }), 'attachment_incompatible', 422);
  rejects(() => f.command('stock', 'replaceCombinationAttachment', {
    combinationId: 'combo-e', combinationVersion: f.versions.combo('combo-e'),
    attachmentId: seed.attachment, attachmentVersion: f.versions.attachment(seed.attachment),
  }), 'replacement_same');

  // A new compatible attachment is found, inspected and confirmed for the retained arrangement.
  f.command('stock', 'registerAttachment', {
    id: 'acc-y', serial: 'sn-acc-y', label: 'Replacement strap', fitsKinds: ['walker'],
  });
  f.command('stock', 'inspectAttachment', {
    attachmentId: 'acc-y', attachmentVersion: 1, passed: true, note: 'Compatible with both frames',
  });
  f.command('intake', 'replaceCombinationAttachment', {
    combinationId: 'combo-e', combinationVersion: f.versions.combo('combo-e'),
    attachmentId: 'acc-y', attachmentVersion: 2, reason: 'Damaged original replaced',
  });
  assert.equal(f.view().combinations.get('combo-e')?.status, 'second-trial');
  assert.equal(f.view().attachments.get('acc-y')?.status, 'available', 'replacement is issued at handover');

  // Second handover now records the second main together with the replacement attachment.
  f.command('dispatch', 'handoverCombination', {
    combinationId: 'combo-e', combinationVersion: f.versions.combo('combo-e'),
    segment: 2, receipt: 'e-d2-new', dueAt: due2,
    items: [
      {itemType: 'main', itemId: seed.asset2, serial: 'sn-' + seed.asset2},
      {itemType: 'attachment', itemId: 'acc-y', serial: 'sn-acc-y'},
    ],
  });
  const receipt2 = receiptLookup(f.view(), actor('dispatch'), 'e-d2-new') as {
    lines: {itemType: string; itemId: string}[];
  };
  assert.deepEqual(receipt2.lines.map(line => [line.itemType, line.itemId]),
    [['main', seed.asset2], ['attachment', 'acc-y']]);
  assert.equal(f.view().attachments.get('acc-y')?.status, 'on-loan');

  f.at('2026-10-13T09:00:00.000Z');
  f.command('dispatch', 'acceptCombinationReturn', {
    combinationId: 'combo-e', combinationVersion: f.versions.combo('combo-e'),
    itemType: 'main', segment: 2, serial: 'sn-' + seed.asset2, receipt: 'e-ret-b', condition: 'clear',
  });
  f.command('dispatch', 'acceptCombinationReturn', {
    combinationId: 'combo-e', combinationVersion: f.versions.combo('combo-e'),
    itemType: 'attachment', attachmentId: 'acc-y', serial: 'sn-acc-y', receipt: 'e-ret-y', condition: 'clear',
  });
  f.command('stock', 'clearCombinationReturn', {
    combinationId: 'combo-e', combinationVersion: f.versions.combo('combo-e'),
    itemType: 'main', segment: 2, passed: true, note: 'Checked',
  });
  f.command('stock', 'clearCombinationReturn', {
    combinationId: 'combo-e', combinationVersion: f.versions.combo('combo-e'),
    itemType: 'attachment', attachmentId: 'acc-y', passed: true, note: 'Checked',
  });
  assert.equal(f.view().combinations.get('combo-e')?.status, 'completed');
});

test('cancelling a whole untouched combination releases every locked resource and settles the case', t => {
  const f = environment(t);
  const seed = seedStation(f);
  bookCombination(f, seed);
  f.at('2026-10-02T08:00:00.000Z');
  f.command('intake', 'cancelCombination', {
    combinationId: 'combo-1', combinationVersion: f.versions.combo('combo-1'),
    reason: 'Family cannot attend either date',
  });
  const view = f.view();
  assert.equal(view.combinations.get('combo-1')?.status, 'cancelled');
  assert.equal(view.cases.get(seed.caseId)?.status, 'assessed');
  assert.equal(view.assets.get(seed.asset1)?.status, 'available');
  assert.equal(view.assets.get(seed.asset2)?.status, 'available');
  assert.equal(view.slots.get(seed.slot1)?.status, 'available');
  assert.equal(view.slots.get(seed.slot2)?.status, 'available');
  rejects(() => f.command('intake', 'cancelCombination', {
    combinationId: 'combo-1', combinationVersion: f.versions.combo('combo-1'), reason: 'again',
  }), 'combination_state');
});

test('retrying the same requestId replays the handover and never issues twice', t => {
  const f = environment(t);
  const seed = seedStation(f);
  bookCombination(f, seed, 'combo-idem');
  f.at(d1Start);
  f.command('assessor', 'fitCombination', {
    combinationId: 'combo-idem', combinationVersion: f.versions.combo('combo-idem'),
    segment: 1, satisfactory: true, evidence: 'Accepted',
  });
  f.at('2026-10-05T09:05:00.000Z');
  const input = {
    combinationId: 'combo-idem', combinationVersion: f.versions.combo('combo-idem'),
    segment: 1, receipt: 'idem-d1', dueAt: due1,
    items: [
      {itemType: 'main', itemId: seed.asset1, serial: 'sn-' + seed.asset1},
      {itemType: 'attachment', itemId: seed.attachment, serial: 'sn-' + seed.attachment},
    ],
  };
  const first = f.command('dispatch', 'handoverCombination', {...input, requestId: 'idem-request-1'});
  const sequence = f.view().sequence;
  const attachmentVersionAfterIssue = f.versions.attachment(seed.attachment);
  const replay = f.command('dispatch', 'handoverCombination', {...input, requestId: 'idem-request-1'});
  assert.deepEqual(replay, first);
  assert.equal(f.view().sequence, sequence);
  assert.equal(f.versions.attachment(seed.attachment), attachmentVersionAfterIssue);
  assert.equal(f.view().attachments.get(seed.attachment)?.status, 'on-loan');
  rejects(() => f.command('dispatch', 'handoverCombination', {
    ...input, requestId: 'idem-request-1', dueAt: '2026-11-01T00:00:00.000Z',
  }), 'request_reused');
  assert.equal(f.view().sequence, sequence);
});

test('combination records and receipt history survive journal reopening', t => {
  const f = environment(t);
  const seed = seedStation(f);
  bookCombination(f, seed, 'combo-r');
  completeFirstSegment(f, seed, 'combo-r', 'r-d1');
  f.store.close();
  const reopened = new JournalStore(f.path);
  try {
    const view = reopened.read();
    const combo = view.combinations.get('combo-r');
    assert.equal(combo?.status, 'first-trial');
    assert.equal(combo?.handoverReceipts[0]?.id, 'r-d1');
    assert.deepEqual(combo?.handoverReceipts[0]?.lines.map(line => line.serial),
      ['sn-walker-a', 'sn-acc-1']);
    const lookup = receiptLookup(view, actor('dispatch'), 'r-d1') as {combinationId: string};
    assert.equal(lookup.combinationId, 'combo-r');
  } finally {
    reopened.close();
  }
});
