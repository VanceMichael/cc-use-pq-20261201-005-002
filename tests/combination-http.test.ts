import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import type {TestContext} from 'node:test';
import {StaffAccounts, stationServer} from '../src/http.js';
import {JournalStore} from '../src/state.js';

const t0 = '2026-10-01T08:00:00.000Z';
const d1Start = '2026-10-05T09:00:00.000Z';
const d1End = '2026-10-05T09:30:00.000Z';
const d2Start = '2026-10-12T09:00:00.000Z';
const d2End = '2026-10-12T09:30:00.000Z';
const targetAt = '2026-10-20T12:00:00.000Z';
const profile = {
  kind: 'walker', minWidthMm: 450, maxWidthMm: 520, loadKg: 100, requiredFeatures: ['brake'],
};

async function api(t: TestContext) {
  const folder = await mkdtemp(join(tmpdir(), 'desk-combo-http-'));
  const store = new JournalStore(join(folder, 'desk.json'));
  const people = [
    {id: 'intake', station: 'east', role: 'intake', token: randomBytes(24).toString('hex')},
    {id: 'assessor', station: 'east', role: 'assessor', token: randomBytes(24).toString('hex')},
    {id: 'stock', station: 'east', role: 'stock', token: randomBytes(24).toString('hex')},
    {id: 'dispatch', station: 'east', role: 'dispatch', token: randomBytes(24).toString('hex')},
    {id: 'supervisor', station: 'east', role: 'supervisor', token: randomBytes(24).toString('hex')},
  ] as const;
  let clock = t0;
  const server = stationServer(store, new StaffAccounts(people.map(p => ({...p}))), () => clock);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.close();
    server.closeIdleConnections();
    await once(server, 'close');
    store.close();
    await rm(folder, {recursive: true, force: true});
  });
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  let counter = 0;
  function authorization(id: string): string {
    const account = people.find(row => row.id === id);
    assert(account);
    return 'Bearer ' + account.token;
  }
  function request(path: string, role?: string, init?: RequestInit) {
    const headers = new Headers(init?.headers);
    if (role) {
      headers.set('Authorization', authorization(role));
    }
    return fetch(base + path, {...init, headers});
  }
  async function command(role: string, name: string, input: Record<string, unknown>, expected = 200) {
    const response = await request('/commands/' + name, role, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({requestId: 'combo-http-' + ++counter, ...input}),
    });
    const value = await response.json();
    assert.equal(response.status, expected, JSON.stringify(value));
    return value as Record<string, unknown>;
  }
  async function get<T>(role: string, path: string): Promise<T> {
    const response = await request(path, role);
    if (response.status !== 200) {
      throw new Error(path + ' -> ' + response.status + ' ' + await response.text());
    }
    return await response.json() as T;
  }
  return {
    setClock: (value: string) => { clock = value; },
    request, command, get,
    view: () => store.read(),
  };
}

test('combination flow is served over HTTP with role checks, planning and receipt queries', async t => {
  const d = await api(t);
  await d.command('stock', 'registerAsset', {
    id: 'ca', serial: 'sn-ca', kind: 'walker', widthMm: 500, loadKg: 190, features: ['brake'],
  });
  await d.command('stock', 'inspect', {assetId: 'ca', assetVersion: 1, passed: true, note: 'ok'});
  await d.command('stock', 'registerAsset', {
    id: 'cb', serial: 'sn-cb', kind: 'walker', widthMm: 510, loadKg: 190, features: ['brake'],
  });
  await d.command('stock', 'inspect', {assetId: 'cb', assetVersion: 1, passed: true, note: 'ok'});
  await d.command('stock', 'registerAttachment', {
    id: 'att-1', serial: 'sn-att-1', fitsKinds: ['walker'],
  });
  await d.command('stock', 'inspectAttachment', {
    attachmentId: 'att-1', attachmentVersion: 1, passed: true, note: 'ok',
  });
  await d.command('assessor', 'addSlot', {
    id: 'cs1', specialist: 'assessor', kinds: ['walker'], startsAt: d1Start, endsAt: d1End,
  });
  await d.command('assessor', 'addSlot', {
    id: 'cs2', specialist: 'assessor', kinds: ['walker'], startsAt: d2Start, endsAt: d2End,
  });
  await d.command('intake', 'openCase', {
    id: 'ccase',
    applicant: {reference: 'http-family', contactChannel: 'desk', district: 'river'},
    requestedKind: 'walker', priority: 'urgent', targetAt,
  });
  await d.command('assessor', 'assess', {
    caseId: 'ccase', caseVersion: 1, profile, evidence: 'Measured',
  });

  const plan = await d.get<{candidates: {attachmentId: string; segment1: {assetId: string}}[]}>('intake',
    '/cases/ccase/combination-plan?limit=12');
  assert.ok(plan.candidates.some(c => c.attachmentId === 'att-1' && c.segment1.assetId === 'ca'));

  const attachments = await d.get<{items: {id: string; status: string}[]}>('stock', '/attachments');
  assert.equal(attachments.items[0]?.id, 'att-1');
  assert.equal(attachments.items[0]?.status, 'available');

  // A dispatch clerk cannot book the combination.
  await d.command('dispatch', 'reserveCombination', {combinationId: 'cx'}, 403);

  const booked = await d.command('intake', 'reserveCombination', {
    combinationId: 'cx-http',
    caseId: 'ccase', caseVersion: 2,
    attachmentId: 'att-1', attachmentVersion: 2,
    segments: [
      {index: 1, assetId: 'ca', assetVersion: 2, slotId: 'cs1', slotVersion: 1},
      {index: 2, assetId: 'cb', assetVersion: 2, slotId: 'cs2', slotVersion: 1},
    ],
  });
  assert.equal(booked.status, 'scheduled');

  const detail = await d.get<{id: string; status: string; segments: unknown[]}>('dispatch', '/combinations/cx-http');
  assert.equal(detail.id, 'cx-http');
  assert.equal(detail.segments.length, 2);
  const desk = await d.get<{combinations: {id: string; nextAction: string}[]}>('intake', '/desk');
  assert.equal(desk.combinations[0]?.id, 'cx-http');

  d.setClock(d1Start);
  await d.command('assessor', 'fitCombination', {
    combinationId: 'cx-http', combinationVersion: 1, segment: 1,
    satisfactory: true, evidence: 'Accepted',
  });
  d.setClock('2026-10-05T09:05:00.000Z');
  await d.command('dispatch', 'handoverCombination', {
    combinationId: 'cx-http', combinationVersion: 2, segment: 1,
    receipt: 'http-d1', dueAt: '2026-10-20T00:00:00.000Z',
    items: [
      {itemType: 'main', itemId: 'ca', serial: 'sn-ca'},
      {itemType: 'attachment', itemId: 'att-1', serial: 'sn-att-1'},
    ],
  });
  const receipt = await d.get<{
    receiptKind: string; lines: {serial: string}[]; outstanding: {serial: string}[];
  }>('stock', '/custody/receipts/http-d1');
  assert.equal(receipt.receiptKind, 'combination-handover');
  assert.deepEqual(receipt.lines.map(line => line.serial), ['sn-ca', 'sn-att-1']);
  assert.deepEqual(receipt.outstanding.map(line => line.serial), ['sn-ca', 'sn-att-1']);

  const custody = await d.get<{combinationOutstanding: number; combinationItems: unknown[]}>('dispatch', '/custody');
  assert.equal(custody.combinationOutstanding, 2);

  // Anonymous access to the new endpoint is rejected.
  const anonymous = await d.request('/combinations/cx-http');
  assert.equal(anonymous.status, 401);
});

test('two HTTP combination bookings cannot overlap the same attachment', async t => {
  const d = await api(t);
  await d.command('stock', 'registerAttachment', {id: 'shared', serial: 'sn-shared', fitsKinds: ['walker']});
  await d.command('stock', 'inspectAttachment', {attachmentId: 'shared', attachmentVersion: 1, passed: true, note: 'ok'});
  for (const [suffix, day] of [['a', '2026-10-05'], ['b', '2026-10-08']] as const) {
    await d.command('stock', 'registerAsset', {
      id: 'm1-' + suffix, serial: 'sn-m1-' + suffix, kind: 'walker',
      widthMm: 500, loadKg: 190, features: ['brake'],
    });
    await d.command('stock', 'inspect', {assetId: 'm1-' + suffix, assetVersion: 1, passed: true, note: 'ok'});
    await d.command('stock', 'registerAsset', {
      id: 'm2-' + suffix, serial: 'sn-m2-' + suffix, kind: 'walker',
      widthMm: 500, loadKg: 190, features: ['brake'],
    });
    await d.command('stock', 'inspect', {assetId: 'm2-' + suffix, assetVersion: 1, passed: true, note: 'ok'});
    await d.command('assessor', 'addSlot', {
      id: 's1-' + suffix, specialist: 'assessor', kinds: ['walker'],
      startsAt: day + 'T09:00:00.000Z', endsAt: day + 'T09:30:00.000Z',
    });
    await d.command('assessor', 'addSlot', {
      id: 's2-' + suffix, specialist: 'assessor', kinds: ['walker'],
      startsAt: (suffix === 'a' ? '2026-10-12' : '2026-10-15') + 'T09:00:00.000Z',
      endsAt: (suffix === 'a' ? '2026-10-12' : '2026-10-15') + 'T09:30:00.000Z',
    });
    await d.command('intake', 'openCase', {
      id: 'case-' + suffix,
      applicant: {reference: 'ref-' + suffix, contactChannel: 'desk', district: 'river'},
      requestedKind: 'walker', priority: 'routine', targetAt: '2026-10-31T12:00:00.000Z',
    });
    await d.command('assessor', 'assess', {
      caseId: 'case-' + suffix, caseVersion: 1, profile, evidence: 'Measured',
    });
  }
  const base = {
    attachmentId: 'shared', attachmentVersion: 2,
    caseVersion: 2,
  };
  const first = await d.command('intake', 'reserveCombination', {
    combinationId: 'cx-a', caseId: 'case-a', ...base,
    segments: [
      {index: 1, assetId: 'm1-a', assetVersion: 2, slotId: 's1-a', slotVersion: 1},
      {index: 2, assetId: 'm2-a', assetVersion: 2, slotId: 's2-a', slotVersion: 1},
    ],
  });
  assert.equal(first.status, 'scheduled');
  const overlap = await d.command('intake', 'reserveCombination', {
    combinationId: 'cx-b', caseId: 'case-b', ...base,
    segments: [
      {index: 1, assetId: 'm1-b', assetVersion: 2, slotId: 's1-b', slotVersion: 1},
      {index: 2, assetId: 'm2-b', assetVersion: 2, slotId: 's2-b', slotVersion: 1},
    ],
  }, 409);
  assert.equal(overlap.error, 'attachment_overlap');
  assert.equal(d.view().combinations.has('cx-b'), false);
});
