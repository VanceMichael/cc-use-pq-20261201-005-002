import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {once} from 'node:events';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {AddressInfo} from 'node:net';
import type {Server} from 'node:http';
import type {StaffRole} from './contracts.js';
import {JournalStore} from './state.js';
import {StaffAccounts, stationServer} from './http.js';

interface Verification {
  readonly name: string;
  readonly observed: string;
}

interface BasicResponse {
  readonly id?: string;
  readonly status?: string;
  readonly version?: number;
  readonly error?: string;
}

async function accept(): Promise<Verification[]> {
  const directory = await mkdtemp(join(tmpdir(), 'equipment-desk-'));
  const roles = ['intake', 'assessor', 'stock', 'dispatch', 'supervisor'] as const;
  const staff = roles.map(role => ({id: role, role, station: 'east', token: randomBytes(24).toString('hex')}));
  const checks: Verification[] = [];
  let now = '2026-10-05T08:00:00.000Z';
  const journal = join(directory, 'station.json');
  const accounts = new StaffAccounts(staff);
  let store = new JournalStore(journal);
  let server: Server | undefined;
  let base = '';
  let requestId = 0;
  async function listen(): Promise<Server> {
    const next = stationServer(store, accounts, () => now);
    next.listen(0, '127.0.0.1');
    await once(next, 'listening');
    const address = next.address() as AddressInfo;
    base = 'http://127.0.0.1:' + address.port;
    return next;
  }
  async function close(): Promise<void> {
    if (server) {
      server.close();
      server.closeIdleConnections();
      await once(server, 'close');
      server = undefined;
    }
    store.close();
  }
  function credentials(role: StaffRole) {
    const account = staff.find(value => value.role === role);
    assert(account);
    return {Authorization: 'Bearer ' + account.token};
  }
  async function command(
    role: StaffRole,
    name: string,
    data: Record<string, unknown>,
    expectedStatus = 200,
  ): Promise<BasicResponse> {
    const response = await fetch(base + '/commands/' + name, {
      method: 'POST',
      headers: {...credentials(role), 'Content-Type': 'application/json'},
      body: JSON.stringify({requestId: 'receipt-' + ++requestId, ...data}),
    });
    const value = await response.json() as BasicResponse;
    assert.equal(response.status, expectedStatus, JSON.stringify(value));
    return value;
  }
  async function get<T>(role: StaffRole, path: string): Promise<T> {
    const response = await fetch(base + path, {headers: credentials(role)});
    assert.equal(response.status, 200, path);
    return await response.json() as T;
  }
  try {
    server = await listen();
    await command('stock', 'registerAsset', {
      id: 'chair-19', serial: 'sample-19', kind: 'wheelchair', widthMm: 520,
      loadKg: 200, features: ['foldable'],
    });
    assert.equal((await command('stock', 'inspect', {
      assetId: 'chair-19', assetVersion: 1, passed: true, note: 'Brakes and latches checked',
    })).status, 'available');
    await command('assessor', 'addSlot', {
      id: 'slot-11', specialist: 'assessor', kinds: ['wheelchair'],
      startsAt: '2026-10-05T09:00:00.000Z', endsAt: '2026-10-05T09:30:00.000Z',
    });
    const opened = {
      requestId: 'first-open', id: 'sample-case',
      applicant: {reference: 'local-22', contactChannel: 'station desk', district: 'east-village'},
      requestedKind: 'wheelchair', priority: 'urgent', targetAt: '2026-10-05T12:00:00.000Z',
    };
    const receipt = await command('intake', 'openCase', opened);
    await command('assessor', 'assess', {
      caseId: 'sample-case', caseVersion: 1, evidence: 'Measured fit at the desk',
      profile: {kind: 'wheelchair', minWidthMm: 480, maxWidthMm: 530, loadKg: 100, requiredFeatures: ['foldable']},
    });
    const plans = await get<{candidates: {assetId: string; slotId: string}[]}>('intake', '/cases/sample-case/plans');
    assert.deepEqual(plans.candidates.map(({assetId, slotId}) => [assetId, slotId]), [['chair-19', 'slot-11']]);
    await command('intake', 'reserve', {
      caseId: 'sample-case', caseVersion: 2, assetId: 'chair-19', assetVersion: 2,
      slotId: 'slot-11', slotVersion: 1,
    });
    const stock = await get<{items: {status: string; caseId: string}[]}>('stock', '/stock');
    assert.equal(stock.items[0]?.status, 'held');
    assert.equal(stock.items[0]?.caseId, 'sample-case');
    checks.push({name: 'allocation', observed: 'Matching assessment, cleared stock and an eligible slot were reserved together'});
    now = '2026-10-05T09:04:00.000Z';
    await command('assessor', 'fit', {
      caseId: 'sample-case', caseVersion: 3, satisfactory: true, evidence: 'Fitting accepted',
    });
    assert.equal((await command('dispatch', 'handover', {
      caseId: 'sample-case', caseVersion: 4, serial: 'sample-typo',
      dueAt: '2026-10-20T00:00:00.000Z', receipt: 'delivery-41',
    }, 409)).error, 'handover_mismatch');
    await command('dispatch', 'handover', {
      caseId: 'sample-case', caseVersion: 4, serial: 'sample-19',
      dueAt: '2026-10-20T00:00:00.000Z', receipt: 'delivery-41',
    });
    now = '2026-10-06T09:03:00.000Z';
    await command('supervisor', 'withdrawAsset', {
      assetId: 'chair-19', assetVersion: 4, notice: 'notice-gear', reason: 'Check attachment straps',
    });
    await command('dispatch', 'acceptReturn', {
      caseId: 'sample-case', caseVersion: 5, serial: 'sample-19', receipt: 'return-41', condition: 'unknown',
    });
    await command('stock', 'clearReturn', {
      caseId: 'sample-case', caseVersion: 6, passed: true, note: 'Loan returned to station',
    });
    const returns = await get<{items: {status: string}[]}>('stock', '/stock');
    assert.equal(returns.items[0]?.status, 'maintenance');
    checks.push({name: 'return', observed: 'Returned stock stayed out of circulation while a withdrawal notice was open'});
    await close();
    store = new JournalStore(journal);
    server = await listen();
    assert.deepEqual(await command('intake', 'openCase', opened), receipt);
    const item = await get<{status: string}>('dispatch', '/cases/sample-case');
    assert.equal(item.status, 'closed');
    const history = await get<{items: {action: string}[]}>('supervisor', '/cases/sample-case/history');
    assert.equal(history.items.filter(row => row.action === 'case-opened').length, 1);
    checks.push({name: 'restart', observed: 'Closed case, recall and the original command receipt survived reopening'});
    return checks;
  } finally {
    await close();
    await rm(directory, {recursive: true, force: true});
  }
}

async function acceptCombination(): Promise<Verification[]> {
  const directory = await mkdtemp(join(tmpdir(), 'equipment-combo-'));
  const roles = ['intake', 'assessor', 'stock', 'dispatch', 'supervisor'] as const;
  const staff = roles.map(role => ({id: role, role, station: 'east', token: randomBytes(24).toString('hex')}));
  const checks: Verification[] = [];
  let clock = '2026-10-01T08:00:00.000Z';
  const journal = join(directory, 'station.json');
  const accounts = new StaffAccounts(staff);
  const store = new JournalStore(journal);
  const server = stationServer(store, accounts, () => clock);
  let base = '';
  let requestId = 0;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address() as AddressInfo;
  base = 'http://127.0.0.1:' + address.port;
  function credentials(role: StaffRole) {
    const account = staff.find(value => value.role === role);
    assert(account);
    return {Authorization: 'Bearer ' + account.token};
  }
  async function command(
    role: StaffRole,
    name: string,
    data: Record<string, unknown>,
    expectedStatus = 200,
  ): Promise<BasicResponse & Record<string, unknown>> {
    const response = await fetch(base + '/commands/' + name, {
      method: 'POST',
      headers: {...credentials(role), 'Content-Type': 'application/json'},
      body: JSON.stringify({requestId: 'combo-accept-' + ++requestId, ...data}),
    });
    const value = await response.json() as BasicResponse & Record<string, unknown>;
    assert.equal(response.status, expectedStatus, JSON.stringify(value));
    return value;
  }
  async function get<T>(role: StaffRole, path: string): Promise<T> {
    const response = await fetch(base + path, {headers: credentials(role)});
    assert.equal(response.status, 200, path);
    return await response.json() as T;
  }
  try {
    await command('stock', 'registerAsset', {
      id: 'combo-chair-a', serial: 'combo-serial-a', kind: 'wheelchair', widthMm: 520,
      loadKg: 200, features: ['foldable'],
    });
    await command('stock', 'inspect', {assetId: 'combo-chair-a', assetVersion: 1, passed: true, note: 'Checked'});
    await command('stock', 'registerAsset', {
      id: 'combo-chair-b', serial: 'combo-serial-b', kind: 'wheelchair', widthMm: 505,
      loadKg: 200, features: ['foldable'],
    });
    await command('stock', 'inspect', {assetId: 'combo-chair-b', assetVersion: 1, passed: true, note: 'Checked'});
    await command('stock', 'registerAttachment', {
      id: 'combo-strap', serial: 'combo-attachment-sn', label: 'Shared mounting strap',
      fitsKinds: ['wheelchair'],
    });
    await command('stock', 'inspectAttachment', {
      attachmentId: 'combo-strap', attachmentVersion: 1, passed: true, note: 'Fits both chairs',
    });
    await command('assessor', 'addSlot', {
      id: 'combo-slot-1', specialist: 'assessor', kinds: ['wheelchair'],
      startsAt: '2026-10-05T09:00:00.000Z', endsAt: '2026-10-05T09:30:00.000Z',
    });
    await command('assessor', 'addSlot', {
      id: 'combo-slot-2', specialist: 'assessor', kinds: ['wheelchair'],
      startsAt: '2026-10-12T09:00:00.000Z', endsAt: '2026-10-12T09:30:00.000Z',
    });
    await command('intake', 'openCase', {
      id: 'combo-case',
      applicant: {reference: 'combo-family', contactChannel: 'station desk', district: 'east-village'},
      requestedKind: 'wheelchair', priority: 'urgent', targetAt: '2026-10-20T12:00:00.000Z',
    });
    await command('assessor', 'assess', {
      caseId: 'combo-case', caseVersion: 1, evidence: 'Two chairs measured against one profile',
      profile: {
        kind: 'wheelchair', minWidthMm: 480, maxWidthMm: 530, loadKg: 100,
        requiredFeatures: ['foldable'],
      },
    });
    const plan = await get<{candidates: {attachmentId: string}[]}>('intake',
      '/cases/combo-case/combination-plan?limit=12');
    assert.ok(plan.candidates.some(candidate => candidate.attachmentId === 'combo-strap'));
    const booked = await command('intake', 'reserveCombination', {
      combinationId: 'combo-trial',
      caseId: 'combo-case', caseVersion: 2,
      attachmentId: 'combo-strap', attachmentVersion: 2,
      segments: [
        {index: 1, assetId: 'combo-chair-a', assetVersion: 2, slotId: 'combo-slot-1', slotVersion: 1},
        {index: 2, assetId: 'combo-chair-b', assetVersion: 2, slotId: 'combo-slot-2', slotVersion: 1},
      ],
    });
    assert.equal(booked.status, 'scheduled');
    checks.push({name: 'combination-booking', observed: 'Latest assessment produced two dated segments and one shared attachment in one formal booking'});

    clock = '2026-10-05T09:04:00.000Z';
    await command('assessor', 'fitCombination', {
      combinationId: 'combo-trial', combinationVersion: 1, segment: 1,
      satisfactory: true, evidence: 'First chair accepted',
    });
    await command('dispatch', 'handoverCombination', {
      combinationId: 'combo-trial', combinationVersion: 2, segment: 1,
      receipt: 'combo-delivery-1', dueAt: '2026-10-20T00:00:00.000Z',
      items: [
        {itemType: 'main', itemId: 'combo-chair-a', serial: 'combo-serial-a'},
        {itemType: 'attachment', itemId: 'combo-strap', serial: 'combo-attachment-sn'},
      ],
    });
    const receipt1 = await get<{lines: {serial: string}[]; outstanding: {serial: string}[]}>('dispatch',
      '/custody/receipts/combo-delivery-1');
    assert.deepEqual(receipt1.lines.map(line => line.serial),
      ['combo-serial-a', 'combo-attachment-sn']);
    checks.push({name: 'combination-first-handover', observed: 'One receipt recorded both physical numbers actually issued'});

    clock = '2026-10-06T09:03:00.000Z';
    await command('dispatch', 'acceptCombinationReturn', {
      combinationId: 'combo-trial', combinationVersion: 3,
      itemType: 'main', segment: 1, serial: 'combo-serial-a',
      receipt: 'combo-return-a', condition: 'clear',
    });
    await command('stock', 'clearCombinationReturn', {
      combinationId: 'combo-trial', combinationVersion: 4,
      itemType: 'main', segment: 1, passed: true, note: 'First chair cleared',
    });
    checks.push({name: 'combination-first-return', observed: 'First main was returned and cleared while the attachment stayed with the family'});

    clock = '2026-10-12T09:04:00.000Z';
    await command('assessor', 'fitCombination', {
      combinationId: 'combo-trial', combinationVersion: 5, segment: 2,
      satisfactory: true, evidence: 'Second chair preferred',
    });
    await command('dispatch', 'handoverCombination', {
      combinationId: 'combo-trial', combinationVersion: 6, segment: 2,
      receipt: 'combo-delivery-2', dueAt: '2026-10-27T00:00:00.000Z',
      attachmentId: 'combo-strap', attachmentSerial: 'combo-attachment-sn',
      items: [{itemType: 'main', itemId: 'combo-chair-b', serial: 'combo-serial-b'}],
    });
    const receipt2 = await get<{lines: {serial: string}[]; outstanding: {serial: string}[]}>('dispatch',
      '/custody/receipts/combo-delivery-2');
    assert.deepEqual(receipt2.lines.map(line => line.serial), ['combo-serial-b']);
    assert.deepEqual(receipt2.outstanding.map(line => line.serial), ['combo-serial-b']);
    const receipt1After = await get<{outstanding: {serial: string}[]}>('dispatch',
      '/custody/receipts/combo-delivery-1');
    assert.deepEqual(receipt1After.outstanding.map(line => line.serial), ['combo-attachment-sn']);
    checks.push({name: 'combination-second-handover', observed: 'Second handover verified the same attachment already on the first receipt and issued only the second chair'});

    clock = '2026-10-13T09:00:00.000Z';
    await command('dispatch', 'acceptCombinationReturn', {
      combinationId: 'combo-trial', combinationVersion: 7,
      itemType: 'main', segment: 2, serial: 'combo-serial-b',
      receipt: 'combo-return-b', condition: 'clear',
    });
    await command('dispatch', 'acceptCombinationReturn', {
      combinationId: 'combo-trial', combinationVersion: 8,
      itemType: 'attachment', attachmentId: 'combo-strap', serial: 'combo-attachment-sn',
      receipt: 'combo-return-x', condition: 'clear',
    });
    await command('stock', 'clearCombinationReturn', {
      combinationId: 'combo-trial', combinationVersion: 9,
      itemType: 'main', segment: 2, passed: true, note: 'Second chair cleared',
    });
    await command('stock', 'clearCombinationReturn', {
      combinationId: 'combo-trial', combinationVersion: 10,
      itemType: 'attachment', attachmentId: 'combo-strap', passed: true, note: 'Attachment checked',
    });
    const final = await get<{status: string}>('supervisor', '/combinations/combo-trial');
    assert.equal(final.status, 'completed');
    const family = await get<{status: string}>('intake', '/cases/combo-case');
    assert.equal(family.status, 'closed');
    checks.push({name: 'combination-completion', observed: 'Both chairs and the shared attachment were returned, inspected and the combination closed'});
    return checks;
  } finally {
    server.close();
    server.closeIdleConnections();
    await once(server, 'close');
    store.close();
    await rm(directory, {recursive: true, force: true});
  }
}

try {
  const baseline = await accept();
  const combination = await acceptCombination();
  process.stdout.write(JSON.stringify({checks: [...baseline, ...combination]}, null, 2) + '\n');
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
