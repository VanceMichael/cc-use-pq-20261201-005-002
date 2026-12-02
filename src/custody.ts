import type {Actor, CaseRecord, CombinationRecord} from './contracts.js';
import {assertRole, fail, present} from './contracts.js';
import type {View} from './state.js';
import {caseAt} from './state.js';

const natural = new Intl.Collator('en', {numeric: true});

type ReceiptKind = 'handover' | 'returnReceipt';

const receiptKinds = ['handover', 'returnReceipt'] as const;

interface CustodyItem {
  readonly caseId: string;
  readonly caseVersion: number;
  readonly assetId: string;
  readonly serial: string;
  readonly handoverReceipt: string;
  readonly handedOverAt: string;
  readonly dueAt: string;
  readonly returnedAt?: string;
  readonly returnReceipt?: string;
  readonly recordedCondition?: string;
  readonly status: 'awaiting-return' | 'overdue' | 'awaiting-inspection';
  readonly withdrawalNotice?: string;
}

export interface CombinationCustodyLine {
  readonly combinationId: string;
  readonly caseId: string;
  readonly combinationVersion: number;
  readonly segment?: 1 | 2;
  readonly receipt: string;
  readonly itemType: 'main' | 'attachment';
  readonly itemId: string;
  readonly serial: string;
  readonly handedOverAt: string;
  readonly dueAt?: string;
  readonly returnedAt?: string;
  readonly returnReceipt?: string;
  readonly recordedCondition?: string;
  readonly clearedAt?: string;
  readonly clearPassed?: boolean;
  readonly status: 'awaiting-return' | 'overdue' | 'awaiting-inspection' | 'cleared';
}

export function custodyTime(at: string, after: string, operation: string): void {
  if (at < after) {
    fail('custody_time', operation + ' predates the preceding operation', 422);
  }
}

function itemForReceipt(
  view: View,
  station: string,
  id: string,
): {item: CaseRecord; kind: ReceiptKind} | undefined {
  for (const item of view.cases.values()) {
    if (item.station !== station) {
      continue;
    }
    for (const kind of receiptKinds) {
      if (item[kind]?.receipt === id) {
        return {item, kind};
      }
    }
  }
  return undefined;
}

/** Every receipt number ever recorded at the station, including combination receipts and lines. */
export function receiptIdUsed(view: View, station: string, id: string): boolean {
  if (itemForReceipt(view, station, id)) {
    return true;
  }
  for (const combo of view.combinations.values()) {
    if (combo.station !== station) {
      continue;
    }
    if (combo.handoverReceipts.some(receipt => receipt.id === id)) {
      return true;
    }
    if (combo.returnReceipts.some(receipt => receipt.id === id)) {
      return true;
    }
  }
  return false;
}

export function checkReceipt(view: View, actor: Actor, id: string, kind: ReceiptKind): string {
  if (receiptIdUsed(view, actor.station, id)) {
    const role = kind === 'handover' ? 'handover' : 'return';
    return fail('receipt_exists', 'This ' + role + ' receipt identifier has already been used');
  }
  return id;
}

interface CombinationReceiptMatch {
  readonly combo: CombinationRecord;
  readonly kind: 'handover' | 'returnReceipt';
  readonly receiptId: string;
}

function combinationReceiptFor(view: View, station: string, id: string): CombinationReceiptMatch | undefined {
  for (const combo of view.combinations.values()) {
    if (combo.station !== station) {
      continue;
    }
    if (combo.handoverReceipts.some(receipt => receipt.id === id)) {
      return {combo, kind: 'handover', receiptId: id};
    }
    if (combo.returnReceipts.some(receipt => receipt.id === id)) {
      return {combo, kind: 'returnReceipt', receiptId: id};
    }
  }
  return undefined;
}

function lineStatus(line: {
  returnedAt?: string; clearedAt?: string; clearPassed?: boolean;
}, dueAt?: string, at?: string): CombinationCustodyLine['status'] {
  if (line.clearedAt) {
    return 'cleared';
  }
  if (line.returnedAt) {
    return 'awaiting-inspection';
  }
  if (dueAt && at && dueAt <= at) {
    return 'overdue';
  }
  return 'awaiting-return';
}

function combinationLines(view: View, actor: Actor, at: string): CombinationCustodyLine[] {
  const rows: CombinationCustodyLine[] = [];
  for (const combo of view.combinations.values()) {
    if (combo.station !== actor.station) {
      continue;
    }
    for (const receipt of combo.handoverReceipts) {
      for (const line of receipt.lines) {
        if (line.clearedAt) {
          // Fully settled lines stay queryable through the receipt lookup, but the desk
          // only tracks physical items still moving through custody.
          continue;
        }
        rows.push({
          combinationId: combo.id,
          caseId: combo.caseId,
          combinationVersion: combo.version,
          segment: receipt.segment,
          receipt: receipt.id,
          itemType: line.itemType,
          itemId: line.itemId,
          serial: line.serial,
          handedOverAt: line.handedOverAt,
          dueAt: receipt.dueAt,
          returnedAt: line.returnedAt,
          returnReceipt: line.returnReceipt,
          recordedCondition: line.condition,
          clearedAt: line.clearedAt,
          clearPassed: line.clearPassed,
          status: lineStatus(line, receipt.dueAt, at),
        });
      }
    }
  }
  return rows;
}

export function receiptLookup(view: View, actor: Actor, id: string) {
  assertRole(actor, 'dispatch', 'stock', 'supervisor');
  const comboMatch = combinationReceiptFor(view, actor.station, id);
  if (comboMatch) {
    const {combo, kind, receiptId} = comboMatch;
    if (kind === 'handover') {
      const receipt = present(combo.handoverReceipts.find(row => row.id === receiptId), 'Handover receipt');
      return {
        sequence: view.sequence,
        receiptKind: 'combination-handover',
        combinationId: combo.id,
        combinationStatus: combo.status,
        caseId: combo.caseId,
        caseStatus: view.cases.get(combo.caseId)?.status,
        kind,
        receipt: receiptId,
        segment: receipt.segment,
        at: receipt.at,
        dueAt: receipt.dueAt,
        officer: receipt.officer,
        lines: receipt.lines.map(line => ({
          itemType: line.itemType,
          itemId: line.itemId,
          serial: line.serial,
          handedOverAt: line.handedOverAt,
          returnedAt: line.returnedAt,
          returnReceipt: line.returnReceipt,
          condition: line.condition,
          clearedAt: line.clearedAt,
          clearPassed: line.clearPassed,
          outstanding: !line.returnedAt,
        })),
        outstanding: receipt.lines
          .filter(line => !line.returnedAt)
          .map(line => ({itemType: line.itemType, itemId: line.itemId, serial: line.serial})),
      };
    }
    const record = present(combo.returnReceipts.find(row => row.id === receiptId), 'Return receipt');
    const handover = combo.handoverReceipts.find(row => row.lines.some(line =>
      line.returnReceipt === receiptId && line.itemId === record.itemId));
    return {
      sequence: view.sequence,
      receiptKind: 'combination-return',
      combinationId: combo.id,
      combinationStatus: combo.status,
      caseId: combo.caseId,
      caseStatus: view.cases.get(combo.caseId)?.status,
      kind,
      receipt: receiptId,
      segment: record.segment,
      at: record.at,
      officer: record.officer,
      itemType: record.itemType,
      itemId: record.itemId,
      serial: record.serial,
      condition: record.condition,
      handoverReceipt: handover?.id,
    };
  }
  const match = itemForReceipt(view, actor.station, id);
  if (!match) {
    return fail('not_found', 'Custody receipt was not recorded at this station', 404);
  }
  const asset = present(view.assets.get(present(match.item.hold, 'Allocation').assetId), 'Asset');
  return {
    sequence: view.sequence, caseId: match.item.id, caseStatus: match.item.status,
    assetId: asset.id, serial: asset.serial, kind: match.kind, receipt: match.item[match.kind],
  };
}

export function custodyDesk(view: View, actor: Actor, at: string) {
  assertRole(actor, 'dispatch', 'stock', 'supervisor');
  const items: CustodyItem[] = [];
  for (const item of view.cases.values()) {
    if (item.station !== actor.station || (item.status !== 'on-loan' && item.status !== 'returning')) {
      continue;
    }
    if (actor.role === 'stock' && item.status !== 'returning') {
      continue;
    }
    const handed = present(item.handover, 'Handover record');
    const asset = present(view.assets.get(present(item.hold, 'Allocation').assetId), 'Asset');
    const returned = item.returnReceipt;
    const status = returned ? 'awaiting-inspection' : handed.dueAt <= at ? 'overdue' : 'awaiting-return';
    items.push({
      caseId: item.id,
      caseVersion: item.version,
      assetId: asset.id,
      serial: asset.serial,
      handoverReceipt: handed.receipt,
      handedOverAt: handed.at,
      dueAt: handed.dueAt,
      returnedAt: returned?.at,
      returnReceipt: returned?.receipt,
      recordedCondition: returned?.condition,
      status,
      withdrawalNotice: asset.withdrawal?.code,
    });
  }
  items.sort((left, right) => Number(Boolean(right.withdrawalNotice)) - Number(Boolean(left.withdrawalNotice)) ||
    left.dueAt.localeCompare(right.dueAt) || left.caseId.localeCompare(right.caseId));
  const combinationItems = combinationLines(view, actor, at)
    .filter(row => actor.role !== 'stock' || row.status === 'awaiting-inspection')
    .sort((left, right) => {
      const due = (left.dueAt ?? '').localeCompare(right.dueAt ?? '');
      return due ||
        left.combinationId.localeCompare(right.combinationId) ||
        left.itemId.localeCompare(right.itemId);
    });
  return {
    evaluatedAt: at, sequence: view.sequence, station: actor.station, items,
    knownOverdue: items.filter(item => item.status === 'overdue').length,
    awaitingInspection: items.filter(item => item.status === 'awaiting-inspection').length,
    combinationItems,
    combinationOverdue: combinationItems.filter(item => item.status === 'overdue').length,
    combinationAwaitingInspection: combinationItems.filter(item => item.status === 'awaiting-inspection').length,
    combinationOutstanding: combinationItems.filter(item => item.status === 'awaiting-return' || item.status === 'overdue').length,
  };
}
