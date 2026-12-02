import type {Unit} from '../core/store.js';
import {boundedTime, fail, id, integer, list, object, unique} from '../core/input.js';
import type {Json, Instant} from '../core/input.js';
import type {Segment} from './segment.js';
import type {WipBatch, WipInspection, WipHold} from './wip.js';
import {wipConsumed} from './wip.js';
import type {Handover, WipUse, WipUseEvidence} from './handover.js';
import {consumedOnLine, receiptLine} from './handover.js';

interface PrepareParams {
  segmentId: string;
  uses: unknown;
  producedAt: Instant;
  backPlant: string;
}

/**
 * 登记分段成品批次的在制品耗用：
 * 只接受已确认交接、归属本后厂、签收可用且尚未用掉的数量；
 * 前段验收依据由台账按前厂记录锁定为快照，后厂不能自证前段证据。
 */
export function prepareWipUses(tx: Unit, params: PrepareParams): WipUse[] {
  const {segmentId, producedAt, backPlant} = params;
  const segment = tx.require<Segment>('segment', segmentId);
  if (segment.backPlant !== backPlant) {
    fail('segment_plant', '成品批次的生产工厂与分段关系的后段工厂不一致', 422);
  }
  const rows = unique(list({wipUses: params.uses}, 'wipUses', 80).map(value => {
    const row = object(value);
    return {handover: id(row, 'handover'), wip: id(row, 'wip'),
      qty: integer(row, 'qty', 1, 1_000_000_000)};
  }), row => row.handover + '|' + row.wip);

  const requestByWip = new Map<string, number>();
  const resolved: WipUse[] = [];
  for (const row of rows) {
    const handover = tx.require<Handover>('handover', row.handover);
    if (handover.segment !== segmentId || handover.brand !== segment.brand) {
      fail('handover_scope', '耗用的交接单不属于该分段关系', 422);
    }
    if (handover.toPlant !== backPlant) {
      fail('handover_destination', '该交接的接收厂不是本成品批次的生产厂', 409);
    }
    if (handover.state !== 'confirmed' || !handover.receipt) {
      fail('handover_not_confirmed', '在制品交接尚未经后厂确认可用数量，不能投用');
    }
    const line = handover.lines.find(item => item.wip === row.wip);
    const receipt = receiptLine(handover, row.wip);
    if (!line || !receipt) {
      fail('unknown_handover_line', '耗用行找不到对应的交接行', 422);
    }
    const alreadyUsed = consumedOnLine(tx, handover.id, row.wip);
    if (alreadyUsed + row.qty > receipt.accepted) {
      fail('wip_quantity', '超过该交接行签收可用且尚未耗用的数量');
    }
    const wip = tx.require<WipBatch>('wip', row.wip);
    // 在制品是前厂的实物批次，更换后段厂时可经新分段关系再次交付；
    // 但必须属于同一品牌、同一前厂与同一份前段委托。
    if (wip.brand !== segment.brand || wip.frontPlant !== segment.frontPlant ||
        wip.agreementId !== segment.frontAgreement) {
      fail('wip_scope', '耗用的在制品不属于该分段关系的前段委托', 422);
    }
    if (!wip.acceptance) {
      fail('wip_not_accepted', '只能使用前厂已验收的在制品');
    }
    const inspection = tx.require<WipInspection>('wipInspection', wip.acceptance.inspection);
    if (inspection.wip !== wip.id || inspection.fingerprint !== wip.acceptance.fingerprint ||
        inspection.findings.length) {
      fail('wip_evidence_invalid', '在制品验收依据缺失或不合格');
    }
    boundedTime(producedAt, wip.producedAt, tx.at);
    boundedTime(producedAt, handover.receipt.confirmedAt, tx.at);

    requestByWip.set(row.wip, (requestByWip.get(row.wip) ?? 0) + row.qty);
    const evidence: WipUseEvidence = {
      inspection: inspection.id, fingerprint: inspection.fingerprint, report: inspection.report,
      collectedAt: inspection.collectedAt, acceptanceAt: wip.acceptance.at,
    };
    resolved.push({handover: handover.id, wip: wip.id, qty: row.qty, evidence});
  }

  // 返工隔离量是对在制品总量中未使用部分的保留，已被隔离的数量不能再投用。
  for (const [wipId, requestQty] of requestByWip) {
    const wip = tx.require<WipBatch>('wip', wipId);
    const holds = tx.all<WipHold>('wipHold').filter(hold => hold.wip === wipId && !hold.lifted);
    const held = holds.reduce((sum, hold) => sum + hold.units, 0);
    const consumed = wipConsumed(tx, wipId);
    if (consumed + requestQty + held > wip.quantity) {
      fail('wip_reserved', '该在制品批次有返工/处置隔离数量，保留部分不能继续投用');
    }
  }
  return resolved;
}
