import {
  Column,
  ColumnOptions,
  CreateDateColumn,
  DefaultNamingStrategy,
  NamingStrategyInterface,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

// Column shorthands implementing the database standards in TDS §4.
export const Id = () => PrimaryGeneratedColumn('uuid');
export const Uuid = (o: ColumnOptions = {}) => Column({ type: 'uuid', ...o });
export const Str = (length = 255, o: ColumnOptions = {}) => Column({ type: 'varchar', length, ...o });
export const Text = (o: ColumnOptions = {}) => Column({ type: 'text', ...o });
export const Bool = (def = false, o: ColumnOptions = {}) => Column({ type: 'boolean', default: def, ...o });
export const Int = (o: ColumnOptions = {}) => Column({ type: 'integer', ...o });
/** NUMERIC(14,2) money. */
export const Money = (o: ColumnOptions = {}) =>
  Column({ type: 'numeric', precision: 14, scale: 2, default: '0', ...o });
/** NUMERIC(14,3) quantity. */
export const Qty = (o: ColumnOptions = {}) =>
  Column({ type: 'numeric', precision: 14, scale: 3, default: '0', ...o });
/** NUMERIC(18,6) unit cost. */
export const Cost = (o: ColumnOptions = {}) =>
  Column({ type: 'numeric', precision: 18, scale: 6, default: '0', ...o });
export const Pct = (o: ColumnOptions = {}) =>
  Column({ type: 'numeric', precision: 7, scale: 4, default: '0', ...o });
export const DateOnly = (o: ColumnOptions = {}) => Column({ type: 'date', ...o });
export const Ts = (o: ColumnOptions = {}) => Column({ type: 'timestamptz', ...o });
export const Json = (o: ColumnOptions = {}) => Column({ type: 'jsonb', ...o });
export const Created = () => CreateDateColumn({ type: 'timestamptz' });
export const Updated = () => UpdateDateColumn({ type: 'timestamptz' });

/** created/updated audit fields for mutable master data. */
export abstract class Audited {
  @Created() createdAt: Date;
  @Uuid({ nullable: true }) createdBy: string | null;
  @Updated() updatedAt: Date;
  @Uuid({ nullable: true }) updatedBy: string | null;
}

const snake = (s: string) =>
  s
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1_$2')
    .toLowerCase();

/** snake_case tables/columns for camelCase entity properties (TDS Appendix A). */
export class SnakeNamingStrategy extends DefaultNamingStrategy implements NamingStrategyInterface {
  tableName(className: string, customName?: string) {
    return customName ?? snake(className);
  }
  columnName(propertyName: string, customName: string | undefined, embeddedPrefixes: string[]) {
    return snake(embeddedPrefixes.concat('').join('_')) + (customName ?? snake(propertyName));
  }
  relationName(propertyName: string) {
    return snake(propertyName);
  }
  joinColumnName(relationName: string, referencedColumnName: string) {
    return snake(`${relationName}_${referencedColumnName}`);
  }
  joinTableName(firstTableName: string, secondTableName: string, firstPropertyName: string) {
    return snake(`${firstTableName}_${firstPropertyName.replace(/\./g, '_')}_${secondTableName}`);
  }
  joinTableColumnName(tableName: string, propertyName?: string, columnName?: string) {
    return snake(`${tableName}_${columnName ?? propertyName}`);
  }
}
