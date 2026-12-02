import type {View} from '../core/store.js';
import type {Actor} from '../core/access.js';
import {role} from '../core/access.js';
import {fail} from '../core/input.js';
import type {Instant} from '../core/input.js';
import {permitCovers} from '../commission/registry.js';
import type {Party, Permit} from '../commission/registry.js';
import type {AgreementVersion} from '../commission/agreement.js';
import {artworkFresh} from '../commission/artwork.js';
import type {Artwork} from '../commission/artwork.js';
import {lotDeviations} from '../plant/deviations.js';
import type {Lot, PackagingProof} from '../plant/lots.js';
import type {Inspection} from '../plant/clearance.js';
import {canReadSegment} from './segment.js';
import type {Segment} from './segment.js';
import {wipBalance, latestWipInspection, wipDesk} from './wip.js';
import type {WipBatch, WipHold, WipInspection} from './wip.js';
import {handoverDesk, consumedOnLine, receiptLine} from './handover.js';
import type {Handover, HandoverReceiptLine, WipUse} from './handover.js';

export interface ChainBlocker {
  stage: 'front' | 'back' | 'chain';
  code: string;
  message: string;
  org: string;
  action: string;
}

function authBlocks(view: View, contract: AgreementVersion, at: Instant, stage: 'front' | 'back',
    brand: string, plant: string, blockers: ChainBlocker[]): void {
  const terms = contract.terms;
  if (at < terms.validFrom || at >= terms.validUntil) {
    blockers.push({stage, code: 'agreement_period', message: '当前办理时间超出该段委托区间', org: plant,
      action: 'amend-agreement'});
  }
  if (!permitCovers(view, terms.brandPermit, brand, terms.category, at)) {
    blockers.push({stage, code: 'permit_scope', message: '委托方资质与该段品类或生效时间不符', org: brand,
      action: 'grant-permit'});
  }
  if (!permitCovers(view, terms.plantPermit, plant, terms.category, at)) {
    const permit = view.find<Permit>('permit', terms.plantPermit);
    const status = !permit ? 'missing' : permit.revoked && permit.revoked.effectiveAt <= at ? 'revoked'
      : permit.validUntil <= at ? 'expired' : permit.validFrom > at ? 'future' : 'scope';
    blockers.push({stage, code: 'permit_scope',
      message: `工厂当前许可不可用（${status}）：各厂对自己接受的加工范围、地点和许可负责`, org: plant,
      action: 'grant-permit'});
  }
}

function backBlocks(view: View, lot: Lot, at: Instant, blockers: ChainBlocker[]): void {
  const contract = view.find<AgreementVersion>('agreementVersion', lot.agreementVersion);
  if (!contract) {
    blockers.push({stage: 'back', code: 'contract_missing', message: '后段委托版本缺失', org: lot.brand,
      action: 'propose-agreement'});
    return;
  }
  authBlocks(view, contract, lot.producedAt, 'back', lot.brand, lot.plant, blockers);
  authBlocks(view, contract, at, 'back', lot.brand, lot.plant, blockers);

  const inspections = view.all<Inspection>('inspection').filter(item => item.lot === lot.id)
    .sort((a, b) => a.collectedAt.localeCompare(b.collectedAt) || a.id.localeCompare(b.id));
  const latest = inspections.at(-1);
  if (!latest) {
    blockers.push({stage: 'back', code: 'inspection_missing', message: '后厂尚未登记成品检验报告',
      org: lot.plant, action: 'record-inspection'});
  } else if (latest.findings.length) {
    blockers.push({stage: 'back', code: 'inspection_failed',
      message: '后段最新检验存在不合格读数，需复检或整改', org: lot.plant, action: 'record-inspection'});
  }

  const deviations = lotDeviations(view, lot.id);
  const open = deviations.find(item => item.state !== 'corrected');
  if (open) {
    blockers.push({stage: 'back', code: 'deviation_open',
      message: open.state === 'open' ? '生产偏差尚未提交整改' : '整改材料尚未经品牌审核通过',
      org: open.state === 'open' ? open.plant : lot.brand,
      action: open.state === 'open' ? 'submit-remedy' : 'review-remedy'});
  }
  const remedyAt = deviations.flatMap(item => item.remedy ? [item.remedy.performedAt] : [])
    .sort().at(-1);
  if (latest && remedyAt && latest.collectedAt < remedyAt) {
    blockers.push({stage: 'back', code: 'inspection_before_remedy',
      message: '放行依据的检验取样早于整改完成时间', org: lot.plant, action: 'record-inspection'});
  }

  const proofs = view.all<PackagingProof>('packaging').filter(item => item.lot === lot.id)
    .sort((a, b) => a.witnessedAt.localeCompare(b.witnessedAt) || a.id.localeCompare(b.id));
  const validProof = proofs.find(item =>
    item.artworkFingerprint === lot.artworkFingerprint && item.applied === lot.produced);
  if (!validProof) {
    blockers.push({stage: 'back', code: 'packaging_missing',
      message: '缺少与本批实贴数量、标签指纹一致的包装清点', org: lot.plant, action: 'check-packaging'});
  } else if (remedyAt && validProof.witnessedAt < remedyAt) {
    blockers.push({stage: 'back', code: 'packaging_before_remedy',
      message: '整改后需要再次确认实贴和清点', org: lot.plant, action: 'check-packaging'});
  }

  const artwork = view.find<Artwork>('artwork', lot.artwork);
  if (!artwork || artwork.agreementVersion !== lot.agreementVersion || artwork.retired ||
      !artwork.brandSign || !artwork.plantSign || !artworkFresh(view, artwork) ||
      artwork.plant !== lot.plant) {
    blockers.push({stage: 'back', code: 'artwork_not_approved',
      message: '最终包装标签未对应已批准的后段委托版本、双方确认或本次实际生产地点',
      org: lot.plant, action: 'create-artwork'});
  }
}

export interface UseStatus {
  use: WipUse;
  handoverId: string;
  wipId: string;
  state: 'ok' | 'not-accepted' | 'evidence-revised' | 'evidence-failed' | 'snapshot-invalid'
    | 'handover-unconfirmed' | 'quantity';
  revisedAfterUse: boolean;
  blocker: ChainBlocker | null;
}

function frontUseBlock(view: View, lot: Lot, use: WipUse, at: Instant, blockers: ChainBlocker[]): UseStatus {
  const push = (blocker: ChainBlocker): UseStatus => {
    blockers.push(blocker);
    return {use, handoverId: use.handover, wipId: use.wip, state: blocker.code === 'wip_evidence_revised'
      ? 'evidence-revised' : blocker.code === 'wip_evidence_failed' ? 'evidence-failed'
      : blocker.code === 'wip_not_accepted' ? 'not-accepted' : 'snapshot-invalid',
      revisedAfterUse: false, blocker};
  };
  const handover = view.find<Handover>('handover', use.handover);
  if (!handover || handover.state !== 'confirmed' || !handover.receipt) {
    return push({stage: 'front', code: 'handover_unconfirmed',
      message: '耗用的工厂间交接尚未经后厂确认', org: lot.plant, action: 'confirm-handover'});
  }
  const receipt = receiptLine(handover, use.wip);
  if (!receipt) {
    return push({stage: 'front', code: 'handover_line_missing',
      message: '交接回执中找不到该在制品行', org: handover.toPlant, action: 'confirm-handover'});
  }
  const used = consumedOnLine(view, handover.id, use.wip);
  if (used > receipt.accepted) {
    return push({stage: 'chain', code: 'wip_quantity',
      message: '交接行累计耗用超过签收可用数量', org: handover.toPlant, action: 'open-lot'});
  }
  const wip = view.find<WipBatch>('wip', use.wip);
  if (!wip) {
    return push({stage: 'front', code: 'wip_missing', message: '在制品批次不存在',
      org: lot.brand, action: 'open-wip'});
  }
  const frontContract = view.find<AgreementVersion>('agreementVersion', wip.agreementVersion);
  if (frontContract) {
    authBlocks(view, frontContract, wip.producedAt, 'front', wip.brand, wip.frontPlant, blockers);
    authBlocks(view, frontContract, at, 'front', wip.brand, wip.frontPlant, blockers);
  }
  const snapshot = view.find<WipInspection>('wipInspection', use.evidence.inspection);
  if (!snapshot || snapshot.fingerprint !== use.evidence.fingerprint || snapshot.findings.length) {
    return push({stage: 'front', code: 'wip_evidence_invalid',
      message: '分装时锁定的前段验收依据缺失或不合格', org: wip.frontPlant, action: 'record-wip-inspection'});
  }
  const latest = latestWipInspection(view, wip.id);
  if (latest && latest.findings.length) {
    return push({stage: 'front', code: 'wip_evidence_failed',
      message: `前段在制品 ${wip.id} 的最新检验报告 ${latest.report} 存在不合格结论，须由前厂返工或处置`,
      org: wip.frontPlant, action: 'hold-wip'});
  }
  if (!wip.acceptance) {
    return push({stage: 'front', code: 'wip_not_accepted',
      message: `前段在制品 ${wip.id} 尚无前厂验收凭据`, org: wip.frontPlant, action: 'accept-wip'});
  }
  if (!latest || wip.acceptance.inspection !== latest.id) {
    const current = wip.acceptance.inspection;
    return push({stage: 'front', code: 'wip_evidence_revised',
      message: `前段证据已修订：分装依据 ${use.evidence.inspection}，当前最新报告 ${latest?.id ?? current} 尚未由前厂重新验收`,
      org: wip.frontPlant, action: 'accept-wip'});
  }
  const revisedAfterUse = wip.acceptance.inspection !== use.evidence.inspection;
  return {use, handoverId: handover.id, wipId: wip.id, state: 'ok',
    revisedAfterUse, blocker: null};
}

/** 收集分段成品批次放行的全部阻断项；空数组表示两阶段依据齐备且当前可放行。 */
export function chainBlocks(view: View, lot: Lot, at: Instant): ChainBlocker[] {
  const blockers: ChainBlocker[] = [];
  if (!lot.segmentId) {
    return blockers;
  }
  const segment = view.find<Segment>('segment', lot.segmentId);
  if (!segment) {
    blockers.push({stage: 'chain', code: 'segment_missing', message: '分段委托关系不存在',
      org: lot.brand, action: 'create-segment'});
    return blockers;
  }
  backBlocks(view, lot, at, blockers);
  for (const use of lot.wipUses ?? []) {
    frontUseBlock(view, lot, use, at, blockers);
  }
  return blockers;
}

export function chainStatus(view: View, lot: Lot, at: Instant) {
  const blockers = chainBlocks(view, lot, at);
  return {releaseable: blockers.length === 0, blockers};
}

function labelVerification(view: View, lot: Lot) {
  const artwork = view.find<Artwork>('artwork', lot.artwork);
  const contract = view.find<AgreementVersion>('agreementVersion', lot.agreementVersion);
  const actualPlant = view.find<Party>('party', lot.plant);
  const approved = Boolean(artwork?.brandSign && artwork?.plantSign) &&
    artwork?.agreementVersion === lot.agreementVersion && !artwork.retired && artworkFresh(view, artwork!);
  const matches = Boolean(artwork && contract && actualPlant &&
    artwork.plant === lot.plant && contract.plant === lot.plant &&
    artwork.plantParty.name === actualPlant.name && artwork.plantParty.address === actualPlant.address);
  return {
    artwork: lot.artwork, fingerprint: lot.artworkFingerprint,
    agreementVersion: lot.agreementVersion, contractPlant: contract?.plant ?? null,
    actualPlant: {id: lot.plant, name: actualPlant?.name ?? null, address: actualPlant?.address ?? null,
      county: actualPlant?.county ?? null},
    artworkPlant: artwork ? {id: artwork.plant, ...artwork.plantParty} : null,
    approved, fresh: artwork ? artworkFresh(view, artwork) : false, matches,
    statement: matches && approved
      ? '最终包装显示已批准的后段委托关系与本次实际生产地点'
      : '标签主体或委托版本与实际生产地点不一致',
  };
}

function decorateUse(view: View, use: WipUse, at: Instant, scopePlant?: string): Record<string, unknown> {
  const handover = view.find<Handover>('handover', use.handover);
  const receiptLineValue = handover ? receiptLine(handover, use.wip) : undefined;
  const wip = view.find<WipBatch>('wip', use.wip);
  const snapshot = view.find<WipInspection>('wipInspection', use.evidence.inspection);
  const latest = wip ? latestWipInspection(view, wip.id) : undefined;
  const holds = wip ? view.all<WipHold>('wipHold').filter(h => h.wip === wip.id) : [];
  const probe = frontUseBlock(view, {id: 'trace', plant: handover?.toPlant ?? ''} as Lot, use, at, []);
  return {
    ...use,
    handover: handover ? {
      id: handover.id, docket: handover.docket, state: handover.state, segment: handover.segment,
      brand: handover.brand, fromPlant: handover.fromPlant, toPlant: handover.toPlant,
      sealedAt: handover.sealedAt, receipt: handover.receipt ?? null,
    } : null,
    receiptLine: receiptLineValue ?? null,
    consumedOnLine: handover ? consumedOnLine(view, handover.id, use.wip) : use.qty,
    wip: wip ? {
      id: wip.id, segment: wip.segment, brand: wip.brand, frontPlant: wip.frontPlant,
      agreementId: wip.agreementId, agreementVersion: wip.agreementVersion, product: wip.product,
      unit: wip.unit, quantity: wip.quantity, producedAt: wip.producedAt, disposition: wip.disposition,
      acceptance: wip.acceptance ?? null, balance: wipBalance(view, wip, scopePlant),
    } : null,
    snapshotInspection: snapshot ? {
      id: snapshot.id, report: snapshot.report, collectedAt: snapshot.collectedAt,
      findings: snapshot.findings, fingerprint: snapshot.fingerprint,
    } : null,
    latestInspection: latest ? {
      id: latest.id, report: latest.report, collectedAt: latest.collectedAt, findings: latest.findings,
    } : null,
    holds,
    revisionState: probe.state,
    revisedAfterUse: probe.revisedAfterUse,
  };
}

/** 品牌/后厂在 /desk/lot 中看到的两阶段流转证据。scopePlant 用于后厂视角的本厂数量账。 */
export function chainLotSection(view: View, lot: Lot, at: Instant, scopePlant?: string) {
  const segment = lot.segmentId ? view.find<Segment>('segment', lot.segmentId) : undefined;
  return {
    segment: segment ?? null,
    status: chainStatus(view, lot, at),
    label: labelVerification(view, lot),
    uses: (lot.wipUses ?? []).map(use => decorateUse(view, use, at, scopePlant)),
  };
}

function handoverBrief(view: View, item: Handover) {
  return {
    id: item.id, revision: item.revision, segment: item.segment, docket: item.docket,
    brand: item.brand, fromPlant: item.fromPlant, toPlant: item.toPlant,
    sealedAt: item.sealedAt, state: item.state, cancellation: item.cancellation ?? null,
    receipt: item.receipt ?? null,
    lines: item.lines.map(line => ({...line, receipt: receiptLine(item, line.wip) ?? null,
      consumed: consumedOnLine(view, item.id, line.wip)})),
  };
}

function wipBrief(view: View, wip: WipBatch, scopePlant?: string) {
  const latest = latestWipInspection(view, wip.id);
  return {
    id: wip.id, revision: wip.revision, segment: wip.segment, frontPlant: wip.frontPlant,
    product: wip.product, unit: wip.unit, quantity: wip.quantity, producedAt: wip.producedAt,
    disposition: wip.disposition, acceptance: wip.acceptance ?? null,
    latestInspection: latest ? {id: latest.id, report: latest.report, collectedAt: latest.collectedAt,
      findings: latest.findings.length} : null,
    balance: wipBalance(view, wip, scopePlant),
    holds: view.all<WipHold>('wipHold').filter(h => h.wip === wip.id && !h.lifted),
  };
}

/** 分段关系工作台：两段交付、在制品账、每个成品批次的放行分诊。 */
export function segmentReadiness(view: View, actor: Actor, segmentId: string, at: Instant) {
  const segment = view.require<Segment>('segment', segmentId);
  if (!canReadSegment(view, actor, segment)) {
    fail('not_found', '记录不存在', 404);
  }
  const party = (org: string) => {
    const value = view.find<Party>('party', org);
    return value ? {id: value.id, name: value.name, type: value.type, address: value.address,
      county: value.county} : {id: org, name: null, type: null, address: null, county: null};
  };
  const handovers = view.all<Handover>('handover').filter(item => item.segment === segment.id)
    .sort((a, b) => a.sealedAt.localeCompare(b.sealedAt) || a.id.localeCompare(b.id))
    .map(item => handoverBrief(view, item));
  // WIP 可能在首次登记后经“更换后段厂”的新分段关系再次交付，因此同时收录
  // 本分段直接登记的 WIP 与本分段交接行引用到的 WIP。
  const segmentWipIds = new Set<string>([
    ...view.all<WipBatch>('wip').filter(item => item.segment === segment.id).map(item => item.id),
    ...view.all<Handover>('handover').filter(item => item.segment === segment.id)
      .flatMap(item => item.lines.map(line => line.wip)),
  ]);
  const scopePlant = (actor.role === 'plant' || actor.role === 'lab' || actor.role === 'warehouse') &&
      actor.org === segment.backPlant ? actor.org : undefined;
  const wips = view.all<WipBatch>('wip').filter(item => segmentWipIds.has(item.id))
    .sort((a, b) => a.producedAt.localeCompare(b.producedAt) || a.id.localeCompare(b.id))
    .map(item => wipBrief(view, item, scopePlant));
  const lots = view.all<Lot>('lot').filter(item => item.segmentId === segment.id)
    .sort((a, b) => a.producedAt.localeCompare(b.producedAt) || a.id.localeCompare(b.id))
    .map(lot => ({
      id: lot.id, revision: lot.revision, disposition: lot.disposition, produced: lot.produced,
      producedAt: lot.producedAt, plant: lot.plant,
      release: lot.release ?? null, rejection: lot.rejection ?? null,
      status: chainStatus(view, lot, at),
    }));
  const frontActions = wips.flatMap(wip => {
    const actions: Array<ChainBlocker & {wip: string}> = [];
    if (!wip.acceptance) {
      actions.push({wip: wip.id, stage: 'front', code: 'wip_not_accepted',
        message: `在制品 ${wip.id} 尚未验收`, org: wip.frontPlant, action: 'accept-wip'});
    }
    const latest = view.all<WipInspection>('wipInspection').filter(i => i.wip === wip.id)
      .sort((a, b) => a.collectedAt.localeCompare(b.collectedAt)).at(-1);
    if (latest?.findings.length) {
      actions.push({wip: wip.id, stage: 'front', code: 'wip_evidence_failed',
        message: `在制品 ${wip.id} 最新检验不合格，需返工处置`, org: wip.frontPlant, action: 'hold-wip'});
    } else if (wip.acceptance && latest && wip.acceptance.inspection !== latest.id) {
      actions.push({wip: wip.id, stage: 'front', code: 'wip_evidence_revised',
        message: `在制品 ${wip.id} 前段证据已修订，待前厂重新验收`, org: wip.frontPlant, action: 'accept-wip'});
    }
    if (wip.holds.length) {
      actions.push({wip: wip.id, stage: 'front', code: 'wip_under_rework',
        message: `在制品 ${wip.id} 有 ${wip.holds.reduce((n, h) => n + h.units, 0)} ${wip.unit} 留待返工处置`,
        org: wip.frontPlant, action: 'lift-wip-hold'});
    }
    return actions;
  });
  return {
    at, segment,
    parties: {brand: party(segment.brand), front: party(segment.frontPlant), back: party(segment.backPlant)},
    handovers, wips, lots, frontActions,
    summary: {
      lots: lots.length,
      releaseable: lots.filter(lot => lot.status.releaseable && lot.disposition === 'open').length,
      blocked: lots.filter(lot => !lot.status.releaseable && lot.disposition === 'open').length,
      released: lots.filter(lot => lot.disposition === 'released').length,
    },
  };
}

/** 品牌按一箱成品回查两段流转；前厂也可经此查看与其在制品相关的成品。 */
export function chainLotDesk(view: View, actor: Actor, lotId: string, at: Instant) {
  const lot = view.require<Lot>('lot', lotId);
  if (!lot.segmentId) {
    fail('not_found', '该批次不是分段委托批次', 404);
  }
  const segment = view.require<Segment>('segment', lot.segmentId);
  if (!canReadSegment(view, actor, segment)) {
    fail('not_found', '记录不存在', 404);
  }
  return {
    lot: {
      id: lot.id, revision: lot.revision, agreementId: lot.agreementId, agreementVersion: lot.agreementVersion,
      artwork: lot.artwork, brand: lot.brand, plant: lot.plant, produced: lot.produced,
      producedAt: lot.producedAt, disposition: lot.disposition, release: lot.release ?? null,
      rejection: lot.rejection ?? null,
    },
    chain: chainLotSection(view, lot, at, actor.org === lot.plant &&
      (actor.role === 'plant' || actor.role === 'lab' || actor.role === 'warehouse') ? lot.plant : undefined),
  };
}

/** 分段链条的岗位工作台：本厂可见的在制品、交接与分段成品批次及放行分诊。 */
export function chainWork(view: View, actor: Actor, at: Instant) {
  role(actor, 'brand', 'plant', 'lab', 'warehouse');
  const segments = view.all<Segment>('segment').filter(segment => canReadSegment(view, actor, segment));
  const segmentIds = new Set(segments.map(segment => segment.id));
  const lots = view.all<Lot>('lot')
    .filter(lot => lot.segmentId && segmentIds.has(lot.segmentId))
    .filter(lot => actor.role === 'brand'
      ? lot.brand === actor.org
      : actor.org === lot.plant ||
        segments.some(segment => segment.id === lot.segmentId && segment.frontPlant === actor.org))
    .map(lot => ({
      id: lot.id, segment: lot.segmentId, revision: lot.revision, disposition: lot.disposition,
      brand: lot.brand, plant: lot.plant, produced: lot.produced, producedAt: lot.producedAt,
      status: chainStatus(view, lot, at),
    }))
    .sort((a, b) => a.producedAt.localeCompare(b.producedAt) || a.id.localeCompare(b.id));
  return {
    at,
    segments: segments.map(segment => ({
      id: segment.id, brand: segment.brand, frontPlant: segment.frontPlant,
      backPlant: segment.backPlant, backProduct: segment.backProduct,
    })),
    wip: wipDesk(view, actor),
    handovers: handoverDesk(view, actor),
    lots,
  };
}
