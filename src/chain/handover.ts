import type {Entity, Unit, View} from '../core/store.js';
import type {Actor} from '../core/access.js';
import {member, owns, role} from '../core/access.js';
import {boundedTime, fail, id, instant, integer, list, object, text, unique, version} from '../core/input.js';
import type {Instant, Json} from '../core/input.js';
import type {Lot} from '../plant/lots.js';
import {currentAgreement} from '../commission/agreement.js';
import type {Agreement} from '../commission/agreement.js';
import type {Segment} from './segment.js';
import type {WipBatch, WipHold} from './wip.js';

/** 成品批次对某条工厂间交接行上在制品的实际耗用，证据快照在登记时由台账锁定。 */
export interface WipUseEvidence {
  inspection: string;
  fingerprint: string;
  report: string;
  collectedAt: Instant;
  acceptanceAt: Instant;
}
export interface WipUse {
  handover: string;
  wip: string;
  qty: number;
  evidence: WipUseEvidence;
}

export interface HandoverLine {
  wip: string;
  qty: number;
}
export interface HandoverReceiptLine {
  wip: string;
  sent: number;
  accepted: number;
  refused: number;
  short: number;
  reason?: string;
}
export interface HandoverReceipt {
  confirmedAt: Instant;
  signedBy: string;
  code: string;
  note?: string;
  lines: HandoverReceiptLine[];
}
export interface Handover extends Entity {
  id: string;
  segment: string;
  brand: string;
  fromPlant: string;
  toPlant: string;
  docket: string;
  sealedAt: Instant;
  lines: HandoverLine[];
  state: 'in-transit' | 'confirmed' | 'cancelled';
  receipt?: HandoverReceipt;
  cancellation?: {at: Instant; reason: string};
}

export function receiptLine(item: Handover, wip: string): HandoverReceiptLine | undefined {
  return item.receipt?.lines.find(line => line.wip === wip);
}

/** 某交接行的在制品已经被多少成品批次耗用（含已登记的全部批次）。 */
export function consumedOnLine(view: View, handoverId: string, wip: string): number {
  return view.all<Lot>('lot').reduce((sum, lot) => {
    const uses = lot.wipUses?.filter(use => use.handover === handoverId && use.wip === wip) ?? [];
    return sum + uses.reduce((n, use) => n + use.qty, 0);
  }, 0);
}

/** 某个在制品批次在所有交接行上的累计签收可用量。 */
export function acceptedForWip(view: View, wipId: string): number {
  return view.all<Handover>('handover')
    .filter(item => item.state === 'confirmed')
    .flatMap(item => item.receipt?.lines ?? [])
    .filter(line => line.wip === wipId)
    .reduce((sum, line) => sum + line.accepted, 0);
}

interface HandoverLineInput {
  wip: string;
  qty: number;
  version?: number;
}

function handoverLines(tx: Unit, body: Json, segment: Segment): HandoverLine[] {
  return unique(list(body, 'lines', 80).map(value => {
    const row = object(value);
    const wipId = id(row, 'wip');
    const wip = tx.require<WipBatch>('wip', wipId);
    if (wip.brand !== segment.brand || wip.frontPlant !== segment.frontPlant ||
        wip.agreementId !== segment.frontAgreement) {
      fail('handover_scope', '交接行的在制品不属于该分段关系的前段委托', 422);
    }
    const qty = integer(row, 'qty', 1, wip.quantity);
    if (row.version !== undefined) {
      tx.assertVersion(wip, integer(row, 'version', 1, Number.MAX_SAFE_INTEGER));
    }
    const prior = tx.all<Handover>('handover')
      .filter(item => item.fromPlant === segment.frontPlant && item.state !== 'cancelled')
      .flatMap(item => item.lines.filter(line => line.wip === wipId).map(line => line.qty))
      .reduce((sum, q) => sum + q, 0);
    const held = tx.all<WipHold>('wipHold')
      .filter(hold => hold.wip === wipId && !hold.lifted)
      .reduce((sum, hold) => sum + hold.units, 0);
    if (prior + qty + held > wip.quantity) {
      fail('handover_quantity', '交接数量超过该在制品批次可交付（含返工隔离）数量');
    }
    return {wip: wipId, qty};
  }), row => row.wip);
}

export function createHandover(tx: Unit, body: Json): Handover {
  role(tx.actor, 'warehouse');
  const segment = tx.require<Segment>('segment', id(body, 'segment'));
  member(tx.actor, segment.frontPlant);
  const frontAgreement = tx.require<Agreement>('agreement', segment.frontAgreement);
  const backAgreement = tx.require<Agreement>('agreement', segment.backAgreement);
  if (frontAgreement.state === 'ended' || backAgreement.state === 'ended') {
    fail('segment_ended', '分段关系中的委托已终止，不能再办理工厂间交付');
  }
  // 交付办理时点，两段委托都须有当前生效的签署版本且双方许可仍覆盖各自品类。
  currentAgreement(tx, segment.frontAgreement, tx.at);
  currentAgreement(tx, segment.backAgreement, tx.at);
  const docket = id(body, 'docket');
  if (tx.all<Handover>('handover').some(item => item.fromPlant === tx.actor.org && item.docket === docket)) {
    fail('handover_docket_used', '工厂间交付单编号已使用');
  }
  const lines = handoverLines(tx, body, segment);
  const item = tx.insert<Handover>('handover', {
    id: id(body, 'handover'), revision: 1, segment: segment.id, brand: segment.brand,
    fromPlant: segment.frontPlant, toPlant: segment.backPlant, docket,
    sealedAt: tx.at, lines, state: 'in-transit',
  });
  tx.audit({kind: 'handover.created', subject: item.id,
    orgs: [item.brand, item.fromPlant, item.toPlant],
    detail: {docket, lines: lines.map(line => ({wip: line.wip, qty: line.qty}))}});
  for (const line of lines) {
    tx.audit({kind: 'handover.dispatched', subject: line.wip,
      orgs: [item.brand, item.fromPlant, item.toPlant],
      detail: {handover: item.id, docket, qty: line.qty, toPlant: item.toPlant}});
  }
  return item;
}

export function confirmHandover(tx: Unit, body: Json): Handover {
  const item = tx.require<Handover>('handover', id(body, 'handover'));
  owns(tx.actor, item.toPlant, 'warehouse');
  tx.assertVersion(item, version(body));
  if (item.state !== 'in-transit') {
    fail('handover_state', '当前交付单不可确认交接');
  }
  const confirmedAt = instant(body.confirmedAt);
  boundedTime(confirmedAt, item.sealedAt, tx.at);
  const code = id(body, 'code');
  if (tx.all<Handover>('handover').some(row => row.toPlant === tx.actor.org && row.receipt?.code === code)) {
    fail('receipt_exists', '交接回执编号已使用');
  }
  const inputLines = unique(list(body, 'lines', 80).map(value => {
    const row = object(value);
    const wip = id(row, 'wip');
    const sent = item.lines.find(line => line.wip === wip);
    if (!sent) {
      fail('unknown_line', '交接确认行找不到对应的交付行', 422);
    }
    const accepted = integer(row, 'accepted', 0, sent.qty);
    const refused = integer(row, 'refused', 0, sent.qty);
    if (accepted + refused > sent.qty) {
      fail('receipt_quantity', '确认可用与拒收数量超过交付数量', 422);
    }
    const reason = refused > 0 ? text(row, 'reason', 300) : (row.reason === undefined ? undefined : text(row, 'reason', 300));
    return {wip, sent: sent.qty, accepted, refused, short: sent.qty - accepted - refused, reason};
  }), row => row.wip);
  if (inputLines.length !== item.lines.length) {
    fail('incomplete_receipt', '交接确认须逐行给出可用、拒收或未到数量', 422);
  }
  const receipt: HandoverReceipt = {
    confirmedAt, signedBy: tx.actor.id, code,
    ...(body.note === undefined ? {} : {note: text(body, 'note', 400)}),
    lines: inputLines,
  };
  const next = tx.change('handover', item, {state: 'confirmed', receipt});
  tx.audit({kind: 'handover.confirmed', subject: item.id,
    orgs: [item.brand, item.fromPlant, item.toPlant],
    detail: {code, confirmedAt, lines: inputLines}});
  for (const line of inputLines) {
    tx.audit({kind: 'handover.receipt-confirmed', subject: line.wip,
      orgs: [item.brand, item.fromPlant, item.toPlant],
      detail: {handover: item.id, code, ...line}});
  }
  return next;
}

export function cancelHandover(tx: Unit, body: Json): Handover {
  const current = tx.require<Handover>('handover', id(body, 'handover'));
  owns(tx.actor, current.fromPlant, 'warehouse');
  tx.assertVersion(current, version(body));
  if (current.state !== 'in-transit') {
    fail('handover_state', '已确认交接的交付单不能撤销');
  }
  const cancellation = {at: tx.at, reason: text(body, 'reason', 300)};
  const next = tx.change('handover', current, {state: 'cancelled', cancellation});
  tx.audit({kind: 'handover.cancelled', subject: current.id,
    orgs: [current.brand, current.fromPlant, current.toPlant], detail: cancellation});
  for (const line of current.lines) {
    tx.audit({kind: 'handover.allocation-reverted', subject: line.wip,
      orgs: [current.brand, current.fromPlant, current.toPlant],
      detail: {handover: current.id, units: line.qty}});
  }
  return next;
}

export function handoverParties(item: Handover): string[] {
  return [item.brand, item.fromPlant, item.toPlant];
}

export function handoverView(view: View, actor: Actor, handoverId: string) {
  const item = view.require<Handover>('handover', handoverId);
  member(actor, ...handoverParties(item));
  const wips = new Map(view.all<WipBatch>('wip').map(wip => [wip.id, wip]));
  return {
    ...item,
    lines: item.lines.map(line => ({
      ...line,
      receipt: receiptLine(item, line.wip) ?? null,
      consumed: consumedOnLine(view, item.id, line.wip),
      wip: wips.get(line.wip) ? {
        id: line.wip, unit: wips.get(line.wip)!.unit, quantity: wips.get(line.wip)!.quantity,
        disposition: wips.get(line.wip)!.disposition,
      } : null,
    })),
  };
}

export function handoverDesk(view: View, actor: Actor) {
  role(actor, 'brand', 'plant', 'lab', 'warehouse');
  return view.all<Handover>('handover')
    .filter(item => handoverParties(item).includes(actor.org))
    .map(item => ({
      id: item.id, revision: item.revision, segment: item.segment, docket: item.docket,
      brand: item.brand, fromPlant: item.fromPlant, toPlant: item.toPlant,
      sealedAt: item.sealedAt, state: item.state, code: item.receipt?.code ?? null,
      awaitingConfirmation: item.state === 'in-transit' && item.toPlant === actor.org,
      lines: item.lines.map(line => {
        const receipt = receiptLine(item, line.wip);
        return {wip: line.wip, sent: line.qty,
          accepted: receipt?.accepted ?? null, refused: receipt?.refused ?? null,
          reason: receipt?.reason ?? null};
      }),
    }))
    .sort((a, b) => b.sealedAt.localeCompare(a.sealedAt) || a.id.localeCompare(b.id));
}
