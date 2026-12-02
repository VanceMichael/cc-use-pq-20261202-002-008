import type {Entity, Unit, View} from '../core/store.js';
import {canonical} from '../core/store.js';
import {digest, owns} from '../core/access.js';
import type {Actor} from '../core/access.js';
import {boundedTime, fail, id, instant, integer, list, object, text, unique, version} from '../core/input.js';
import type {Instant, Json} from '../core/input.js';
import {currentAgreement, assertTerms} from '../commission/agreement.js';
import type {AgreementVersion} from '../commission/agreement.js';
import type {Party} from '../commission/registry.js';
import {readingsOf} from '../plant/readings.js';
import type {Finding, Reading} from '../plant/readings.js';
import type {Lot, SourceLot} from '../plant/lots.js';
import type {Segment} from './segment.js';
import type {Handover} from './handover.js';

export interface WipInspection extends Entity {
  wip: string;
  report: string;
  inspector: string;
  collectedAt: Instant;
  recordedAt: Instant;
  readings: Reading[];
  findings: Finding[];
  fingerprint: string;
}

export interface WipAcceptance {
  at: Instant;
  by: string;
  inspection: string;
  fingerprint: string;
  report: string;
}

export interface WipBatch extends Entity {
  id: string;
  segment: string;
  brand: string;
  frontPlant: string;
  agreementId: string;
  agreementVersion: string;
  product: string;
  unit: string;
  quantity: number;
  producedAt: Instant;
  bookedAt: Instant;
  sources: SourceLot[];
  disposition: 'open' | 'accepted';
  acceptance?: WipAcceptance;
}

export interface WipHold extends Entity {
  wip: string;
  units: number;
  reason: string;
  at: Instant;
  placedBy: string;
  placedByOrg: string;
  lifted?: {at: Instant; by: string; reason: string};
}

function wipSources(body: Json): SourceLot[] {
  return unique(list(body, 'sources', 200).map(value => {
    const row = object(value);
    return {supplier: id(row, 'supplier'), supplierLot: id(row, 'supplierLot'),
      material: id(row, 'material'), quantityGrams: integer(row, 'quantityGrams', 1, 1_000_000_000)};
  }), row => JSON.stringify([row.supplier, row.supplierLot, row.material]));
}

export function openWip(tx: Unit, body: Json): WipBatch {
  const segment = tx.require<Segment>('segment', id(body, 'segment'));
  // 前段在制品由前段工厂的生产岗位登记，机构必须是分段关系的前厂。
  owns(tx.actor, segment.frontPlant, 'plant');
  const producedAt = instant(body.producedAt);
  // 在制品按生产时间绑定前段委托当时生效的已签版本（换版后新批次自然绑定新版本）。
  const contract = currentAgreement(tx, segment.frontAgreement, producedAt);
  // 登记办理时点仍须在委托区间内且前厂/品牌当前许可覆盖该前段品类。
  assertTerms(tx, contract, tx.at);
  boundedTime(producedAt, contract.issuedAt, tx.at);
  const quantity = integer(body, 'quantity', 1, 1_000_000_000);
  const unit = text(body, 'unit', 30);
  const reserved = tx.all<WipBatch>('wip')
    .filter(wip => wip.agreementVersion === contract.id)
    .reduce((sum, wip) => sum + wip.quantity, 0);
  if (reserved + quantity > contract.terms.maxUnits) {
    fail('agreement_capacity', '在制品数量超过前段委托版本的上限');
  }
  const item = tx.insert<WipBatch>('wip', {
    id: id(body, 'wip'), revision: 1, segment: segment.id, brand: segment.brand,
    frontPlant: segment.frontPlant, agreementId: segment.frontAgreement,
    agreementVersion: contract.id, product: contract.terms.product, unit, quantity,
    producedAt, bookedAt: tx.at, sources: wipSources(body), disposition: 'open',
  });
  tx.audit({kind: 'wip.opened', subject: item.id, orgs: [item.brand, item.frontPlant],
    detail: {segment: segment.id, agreementVersion: contract.id, quantity, unit, producedAt}});
  return item;
}

export function latestWipInspection(view: View, wipId: string): WipInspection | undefined {
  return view.all<WipInspection>('wipInspection').filter(item => item.wip === wipId)
    .sort((a, b) => a.collectedAt.localeCompare(b.collectedAt) || a.id.localeCompare(b.id)).at(-1);
}

export function recordWipInspection(tx: Unit, body: Json): WipInspection {
  const wip = tx.require<WipBatch>('wip', id(body, 'wip'));
  owns(tx.actor, wip.frontPlant, 'lab');
  tx.assertVersion(wip, version(body));
  const contract = tx.require<AgreementVersion>('agreementVersion', wip.agreementVersion);
  const collectedAt = instant(body.collectedAt);
  boundedTime(collectedAt, wip.producedAt, tx.at);
  const previous = latestWipInspection(tx, wip.id);
  if (previous && previous.collectedAt >= collectedAt) {
    fail('inspection_order', '复检取样必须晚于已有报告的取样时间');
  }
  const {readings, findings} = readingsOf(body, contract.terms.metrics);
  const report = id(body, 'report');
  if (tx.all<WipInspection>('wipInspection').some(item => item.report === report &&
      tx.require<WipBatch>('wip', item.wip).frontPlant === wip.frontPlant)) {
    fail('inspection_report_used', '该工厂已使用这个在制品检验报告编号');
  }
  const fingerprint = digest(canonical({wip: wip.id, report, collectedAt, readings}));
  const item = tx.insert<WipInspection>('wipInspection', {
    id: id(body, 'inspection'), revision: 1, wip: wip.id, report, inspector: tx.actor.id,
    collectedAt, recordedAt: tx.at, readings, findings, fingerprint,
  });
  tx.change('wip', wip, {});
  tx.audit({kind: 'wip.inspected', subject: wip.id, orgs: [wip.brand, wip.frontPlant],
    detail: {inspection: item.id, report, collectedAt, findings}});
  return item;
}

export function acceptWip(tx: Unit, body: Json): WipBatch {
  const wip = tx.require<WipBatch>('wip', id(body, 'wip'));
  owns(tx.actor, wip.frontPlant, 'plant', 'lab');
  tx.assertVersion(wip, version(body));
  const inspection = tx.require<WipInspection>('wipInspection', id(body, 'inspection'));
  if (inspection.wip !== wip.id || inspection.fingerprint !== text(body, 'inspectionFingerprint')) {
    fail('inspection_conflict', '验收必须对应本在制品当前的检验报告指纹');
  }
  if (inspection.findings.length) {
    fail('inspection_failed', '带不合格结论的检验报告不能作为验收依据');
  }
  const latest = latestWipInspection(tx, wip.id);
  if (!latest || latest.id !== inspection.id) {
    fail('inspection_stale', '只有最新一次合格检验可以作为当前验收依据');
  }
  if (wip.acceptance?.inspection === inspection.id) {
    fail('wip_already_accepted', '该检验报告已作为在制品验收依据');
  }
  const acceptance: WipAcceptance = {at: tx.at, by: tx.actor.id, inspection: inspection.id,
    fingerprint: inspection.fingerprint, report: inspection.report};
  const first = !wip.acceptance;
  const next = tx.change('wip', wip, {acceptance, disposition: 'accepted'});
  tx.audit({kind: first ? 'wip.accepted' : 'wip.reaccepted', subject: wip.id,
    orgs: [wip.brand, wip.frontPlant], detail: {acceptance, previous: wip.acceptance ?? null}});
  return next;
}

export function activeWipHolds(view: View, wipId: string): WipHold[] {
  return view.all<WipHold>('wipHold').filter(hold => hold.wip === wipId && !hold.lifted);
}

export function wipHoldUnits(view: View, wipId: string): number {
  return activeWipHolds(view, wipId).reduce((sum, hold) => sum + hold.units, 0);
}

/** 成品批次对该在制品的累计耗用数量（按 WipUse 汇总）。 */
export function wipConsumed(view: View, wipId: string): number {
  return view.all<Lot>('lot')
    .reduce((sum, lot) => sum + (lot.wipUses ?? [])
      .filter(use => use.wip === wipId).reduce((n, use) => n + use.qty, 0), 0);
}

export function holdWip(tx: Unit, body: Json): WipHold {
  const wip = tx.require<WipBatch>('wip', id(body, 'wip'));
  if (tx.actor.role === 'brand') {
    owns(tx.actor, wip.brand, 'brand');
  } else {
    owns(tx.actor, wip.frontPlant, 'plant', 'warehouse');
  }
  tx.assertVersion(wip, version(body));
  const units = integer(body, 'units', 1, wip.quantity);
  const free = wip.quantity - wipConsumed(tx, wip.id) - wipHoldUnits(tx, wip.id);
  if (units > free) {
    fail('wip_hold_exceeds', '返工隔离数量不能超过尚未使用且未隔离的在制品数量');
  }
  const hold = tx.insert<WipHold>('wipHold', {
    id: id(body, 'hold'), revision: 1, wip: wip.id, units,
    reason: text(body, 'reason', 300), at: tx.at, placedBy: tx.actor.id, placedByOrg: tx.actor.org,
  });
  tx.change('wip', wip, {});
  tx.audit({kind: 'wip.held', subject: wip.id, orgs: [wip.brand, wip.frontPlant],
    detail: {hold: hold.id, units, reason: hold.reason, placedByOrg: hold.placedByOrg}});
  return hold;
}

export function liftWipHold(tx: Unit, body: Json): WipHold {
  const hold = tx.require<WipHold>('wipHold', id(body, 'hold'));
  const wip = tx.require<WipBatch>('wip', hold.wip);
  if (tx.actor.role === 'brand') {
    owns(tx.actor, wip.brand, 'brand');
  } else {
    owns(tx.actor, wip.frontPlant, 'plant', 'warehouse');
  }
  tx.assertVersion(hold, version(body));
  if (hold.lifted) {
    fail('hold_lifted', '该在制品隔离已经解除');
  }
  const lifted = {at: tx.at, by: tx.actor.id, reason: text(body, 'reason', 300)};
  const next = tx.change('wipHold', hold, {lifted});
  tx.change('wip', wip, {});
  tx.audit({kind: 'wip.hold-lifted', subject: wip.id, orgs: [wip.brand, wip.frontPlant],
    detail: {hold: hold.id, ...lifted}});
  return next;
}

export interface WipBalance {
  produced: number;
  handed: number;
  accepted: number;
  refused: number;
  short: number;
  consumed: number;
  held: number;
  atFront: number;
  receivedAtBack: number;
  availableAtBack: number;
  unused: number;
  handable: number;
  freeToHold: number;
}

/**
 * 以在制品批号为中心的两段数量账：交付只是位移，耗用才减少在制品总量。
 * 传入 forPlant（某后厂机构）时，只统计发给该厂的交接行与该厂成品的耗用，
 * 用于“更换后段厂后，新厂可用量只在自己的交接确认后变化”。
 */
export function wipBalance(view: View, wip: WipBatch, forPlant?: string): WipBalance {
  const handovers = view.all<Handover>('handover')
    .filter(item => item.lines.some(line => line.wip === wip.id) && item.state !== 'cancelled' &&
      (!forPlant || item.toPlant === forPlant));
  let handed = 0, accepted = 0, refused = 0, short = 0;
  for (const handover of handovers) {
    for (const line of handover.lines.filter(line => line.wip === wip.id)) {
      handed += line.qty;
      const receipt = handover.receipt?.lines.find(row => row.wip === wip.id);
      if (receipt) {
        accepted += receipt.accepted;
        refused += receipt.refused;
        short += receipt.short;
      }
    }
  }
  let consumed = wipConsumed(view, wip.id);
  if (forPlant) {
    const toPlantOf = new Map(view.all<Handover>('handover').map(item => [item.id, item.toPlant]));
    consumed = view.all<Lot>('lot').reduce((sum, lot) => sum + (lot.wipUses ?? [])
      .filter(use => use.wip === wip.id && toPlantOf.get(use.handover) === forPlant)
      .reduce((n, use) => n + use.qty, 0), 0);
  }
  const held = wipHoldUnits(view, wip.id);
  return {
    produced: wip.quantity, handed, accepted, refused, short, consumed, held,
    atFront: wip.quantity - handed,
    receivedAtBack: accepted,
    availableAtBack: accepted - consumed,
    unused: wip.quantity - wipConsumed(view, wip.id),
    handable: wip.quantity - handed - held,
    freeToHold: wip.quantity - wipConsumed(view, wip.id) - held,
  };
}

function relatedBackOrgs(view: View, wipId: string): string[] {
  return view.all<Handover>('handover')
    .filter(item => item.lines.some(line => line.wip === wipId))
    .map(item => item.toPlant);
}

/** 后厂岗位只看本厂接收池的数量账；品牌、前厂、登记台看全链账。 */
function balanceScope(actor: Actor, wip: WipBatch): string | undefined {
  if (actor.role === 'plant' || actor.role === 'lab' || actor.role === 'warehouse') {
    if (actor.org !== wip.brand && actor.org !== wip.frontPlant) {
      return actor.org;
    }
  }
  return undefined;
}

export function wipView(view: View, actor: Actor, wipId: string) {
  const wip = view.require<WipBatch>('wip', wipId);
  const relatedBacks = new Set(relatedBackOrgs(view, wipId));
  const allowed = actor.role === 'registry' || actor.org === wip.brand ||
    actor.org === wip.frontPlant || relatedBacks.has(actor.org) ||
    (actor.role === 'regulator' &&
      [wip.brand, wip.frontPlant].some(org => view.find<Party>('party', org)?.county === actor.org));
  if (!allowed) {
    fail('not_found', '记录不存在', 404);
  }
  const inspections = view.all<WipInspection>('wipInspection')
    .filter(item => item.wip === wipId)
    .sort((a, b) => a.collectedAt.localeCompare(b.collectedAt) || a.id.localeCompare(b.id));
  const holds = view.all<WipHold>('wipHold').filter(hold => hold.wip === wipId)
    .sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
  // 各厂只看与自己相关的交接：品牌与前厂可见全部，后厂只可见发给自己的交接。
  const handovers = view.all<Handover>('handover')
    .filter(item => item.lines.some(line => line.wip === wipId) &&
      (actor.role === 'registry' || actor.org === wip.brand || actor.org === wip.frontPlant ||
        item.toPlant === actor.org))
    .sort((a, b) => b.sealedAt.localeCompare(a.sealedAt) || a.id.localeCompare(b.id));
  const usedBy = view.all<Lot>('lot')
    .filter(lot => (lot.wipUses ?? []).some(use => use.wip === wipId) &&
      (actor.role === 'registry' || actor.org === wip.brand || actor.org === wip.frontPlant ||
        lot.plant === actor.org))
    .map(lot => ({
      lot: lot.id, revision: lot.revision, brand: lot.brand, plant: lot.plant,
      disposition: lot.disposition, produced: lot.produced, producedAt: lot.producedAt,
      released: Boolean(lot.release),
      uses: (lot.wipUses ?? []).filter(use => use.wip === wipId)
        .map(use => ({handover: use.handover, qty: use.qty})),
    }));
  const history = view.activity(wipId, 0, 100, actor.org);
  return {wip, balance: wipBalance(view, wip, balanceScope(actor, wip)), inspections, holds, handovers, usedBy, history};
}

export function wipDesk(view: View, actor: Actor) {
  owns(actor, actor.org, 'brand', 'plant', 'lab', 'warehouse');
  return view.all<WipBatch>('wip')
    .filter(wip => {
      if (actor.org === wip.brand || actor.org === wip.frontPlant) {
        return true;
      }
      return relatedBackOrgs(view, wip.id).includes(actor.org);
    })
    .map(wip => {
      const latest = latestWipInspection(view, wip.id);
      return {
        wip: wip.id, revision: wip.revision, segment: wip.segment, brand: wip.brand,
        frontPlant: wip.frontPlant, product: wip.product, unit: wip.unit, quantity: wip.quantity,
        producedAt: wip.producedAt, disposition: wip.disposition,
        acceptance: wip.acceptance ?? null,
        latestInspection: latest ? {id: latest.id, report: latest.report, collectedAt: latest.collectedAt,
          findings: latest.findings.length} : null,
        balance: wipBalance(view, wip, balanceScope(actor, wip)),
      };
    })
    .sort((a, b) => a.producedAt.localeCompare(b.producedAt) || a.wip.localeCompare(b.wip));
}
