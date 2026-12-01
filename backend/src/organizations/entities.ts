import { Check, Entity, Index, JoinColumn, ManyToOne } from 'typeorm';
import type { Relation } from 'typeorm';
import { Audited, Created, Id, Str, Text, Uuid } from '../database/columns.js';

@Entity('organizations')
export class Organization {
  @Id() id: string;
  @Str(150) name: string;
  @Text({ nullable: true }) address: string | null;
  @Str(40, { nullable: true }) phone: string | null;
  @Str(150, { nullable: true }) email: string | null;
  @Str(20, { default: 'ACTIVE' }) status: string;
  @Created() createdAt: Date;
}

export const BRANCH_TYPES = ['SHOP', 'CENTRAL'] as const;

@Entity('branches')
@Check('chk_branches_status', `status IN ('ACTIVE','INACTIVE')`)
@Check('chk_branches_type', `branch_type IN ('SHOP','CENTRAL')`)
export class Branch extends Audited {
  @Id() id: string;
  @Uuid() organizationId: string;
  @ManyToOne(() => Organization) @JoinColumn({ name: 'organization_id' }) organization?: Relation<Organization>;
  @Str(150) name: string;
  /** Short code used in document numbers, e.g. B01. */
  @Index('uq_branches_code', { unique: true }) @Str(10) code: string;
  @Text({ nullable: true }) address: string | null;
  @Str(40, { nullable: true }) phone: string | null;
  @Str(40, { default: 'FAIR_PRICE_SHOP' }) shopType: string;
  /** SHOP = selling branch; CENTRAL = central purchasing store that distributes by transfer. */
  @Str(20, { default: 'SHOP' }) branchType: string;
  @Str(60, { default: 'Asia/Dhaka' }) timezone: string;
  @Str(20, { default: 'ACTIVE' }) status: string;
}
