import { Entity, Index, PrimaryColumn } from 'typeorm';
import { Created, Id, Json, Str, Text, Updated, Uuid } from '../database/columns.js';
import { Column } from 'typeorm';

@Entity('system_settings')
export class SystemSetting {
  @PrimaryColumn({ type: 'varchar', length: 80 }) key: string;
  @Json() value: unknown;
  @Str(300, { nullable: true }) description: string | null;
  @Updated() updatedAt: Date;
  @Uuid({ nullable: true }) updatedBy: string | null;
}

/** Gap-tolerant, duplicate-free document numbering (one row per scope/type/period). */
@Entity('document_sequences')
export class DocumentSequence {
  @PrimaryColumn({ type: 'varchar', length: 20 }) scope: string;
  @PrimaryColumn({ type: 'varchar', length: 10 }) docType: string;
  @PrimaryColumn({ type: 'varchar', length: 10 }) period: string;
  @Column({ type: 'bigint', default: 0 }) lastNumber: string;
}

/** Append-only audit trail (SRS §47). Rows are protected by a database trigger. */
@Entity('audit_logs')
@Index('idx_audit_logs_created', ['createdAt'])
@Index('idx_audit_logs_entity', ['entityType', 'entityId'])
export class AuditLog {
  @Id() id: string;
  @Uuid({ nullable: true }) userId: string | null;
  @Str(60, { nullable: true }) username: string | null;
  @Str(30, { nullable: true }) role: string | null;
  @Uuid({ nullable: true }) branchId: string | null;
  @Str(60) action: string;
  @Str(40) module: string;
  @Str(60, { nullable: true }) entityType: string | null;
  @Str(60, { nullable: true }) entityId: string | null;
  @Str(60, { nullable: true }) reference: string | null;
  @Json({ nullable: true }) beforeJson: unknown;
  @Json({ nullable: true }) afterJson: unknown;
  @Text({ nullable: true }) remarks: string | null;
  @Str(64, { nullable: true }) ip: string | null;
  @Str(40, { nullable: true }) requestId: string | null;
  @Created() createdAt: Date;
}
