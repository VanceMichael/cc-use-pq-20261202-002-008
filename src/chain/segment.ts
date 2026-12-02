import type {Entity, Unit, View} from '../core/store.js';
import type {Actor} from '../core/access.js';
import {role} from '../core/access.js';
import {fail, id, text} from '../core/input.js';
import type {Instant, Json} from '../core/input.js';
import {assertTerms} from '../commission/agreement.js';
import type {Agreement, AgreementVersion} from '../commission/agreement.js';
import type {Party} from '../commission/registry.js';

/**
 * 分段委托关系：同一品牌把前段加工（frontAgreement/frontPlant）与成品分装
 * （backAgreement/backPlant）分别委托给不同工厂，并把两份已签委托版本关联起来。
 * 普通单厂批次不需要分段关系，仍走原有 open-lot 流程。
 */
export interface Segment extends Entity {
  id: string;
  brand: string;
  frontAgreement: string;
  frontVersion: string;
  frontPlant: string;
  backAgreement: string;
  backVersion: string;
  backPlant: string;
  frontProduct: string;
  backProduct: string;
  createdAt: Instant;
}

function loadSignedVersion(view: View, agreementId: string, versionId: string): AgreementVersion {
  const agreement = view.require<Agreement>('agreement', agreementId);
  const snapshot = view.require<AgreementVersion>('agreementVersion', versionId);
  if (snapshot.agreementId !== agreementId) {
    fail('segment_version', '分段关系引用的签署版本不属于该委托', 422);
  }
  if (agreement.state === 'ended') {
    fail('agreement_ended', '终止后的委托不能建立分段关系');
  }
  if (snapshot.issuedAt > snapshot.terms.validUntil) {
    fail('agreement_period', '委托版本已超出有效期', 422);
  }
  return snapshot;
}

export function createSegment(tx: Unit, body: Json): Segment {
  role(tx.actor, 'brand');
  const brand = tx.actor.org;
  const frontAgreementId = id(body, 'frontAgreement');
  const backAgreementId = id(body, 'backAgreement');
  if (frontAgreementId === backAgreementId) {
    fail('segment_split', '分段委托的前段与后段必须是两份独立委托', 422);
  }
  const front = tx.require<Agreement>('agreement', frontAgreementId);
  const back = tx.require<Agreement>('agreement', backAgreementId);
  if (front.brand !== brand || back.brand !== brand) {
    fail('not_found', '分段关系只能关联本品牌的委托', 404);
  }
  const frontVersionId = text(body, 'frontVersion', 120);
  const backVersionId = text(body, 'backVersion', 120);
  const frontContract = loadSignedVersion(tx, frontAgreementId, frontVersionId);
  const backContract = loadSignedVersion(tx, backAgreementId, backVersionId);
  if (frontContract.plant === backContract.plant) {
    fail('segment_plants', '前段加工与成品分装必须由不同工厂承担', 422);
  }
  const frontParty = tx.require<Party>('party', frontContract.plant);
  const backParty = tx.require<Party>('party', backContract.plant);
  if (frontParty.type !== 'plant' || backParty.type !== 'plant') {
    fail('wrong_party_kind', '两段受托方都必须是生产工厂', 422);
  }
  assertTerms(tx, frontContract, tx.at > frontContract.terms.validFrom ? tx.at : frontContract.terms.validFrom);
  assertTerms(tx, backContract, tx.at > backContract.terms.validFrom ? tx.at : backContract.terms.validFrom);
  const item = tx.insert<Segment>('segment', {
    id: id(body, 'segment'), revision: 1, brand,
    frontAgreement: frontAgreementId, frontVersion: frontContract.id, frontPlant: frontContract.plant,
    backAgreement: backAgreementId, backVersion: backContract.id, backPlant: backContract.plant,
    frontProduct: frontContract.terms.product, backProduct: backContract.terms.product,
    createdAt: tx.at,
  });
  tx.audit({kind: 'segment.created', subject: item.id,
    orgs: [brand, item.frontPlant, item.backPlant],
    detail: {front: {agreement: frontAgreementId, version: frontContract.id},
      back: {agreement: backAgreementId, version: backContract.id}}});
  return item;
}

/** 分段关系的可见范围：品牌、两段工厂、登记台，以及属地匹配的收件台。 */
export function canReadSegment(view: View, actor: Actor, segment: Segment): boolean {
  if (actor.role === 'registry') {
    return true;
  }
  if ([segment.brand, segment.frontPlant, segment.backPlant].includes(actor.org)) {
    return true;
  }
  if (actor.role === 'regulator') {
    const counties = [segment.brand, segment.frontPlant, segment.backPlant]
      .map(org => view.find<Party>('party', org)?.county);
    return counties.includes(actor.org);
  }
  return false;
}

export function segmentDesk(view: View, actor: Actor) {
  role(actor, 'brand', 'plant', 'lab', 'warehouse', 'registry', 'regulator');
  return view.all<Segment>('segment')
    .filter(segment => canReadSegment(view, actor, segment))
    .map(segment => ({
      id: segment.id, revision: segment.revision, brand: segment.brand,
      frontPlant: segment.frontPlant, backPlant: segment.backPlant,
      frontAgreement: segment.frontAgreement, frontVersion: segment.frontVersion,
      backAgreement: segment.backAgreement, backVersion: segment.backVersion,
      frontProduct: segment.frontProduct, backProduct: segment.backProduct,
      createdAt: segment.createdAt,
    }))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}
