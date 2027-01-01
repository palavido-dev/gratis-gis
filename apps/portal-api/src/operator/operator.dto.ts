// SPDX-License-Identifier: AGPL-3.0-or-later
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsDefined,
  IsEmail,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
} from 'class-validator';

const trim = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;
const trimLower = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim().toLowerCase() : value;

/** A short label: plan and region names. */
const LABEL = /^[A-Za-z0-9][A-Za-z0-9 ._:/-]{0,59}$/;

export class CreateOrgDto {
  /** Checked against the shared slug rule by the controller. */
  @IsString() @MaxLength(80) slug!: string;
  @Transform(trim) @IsString() @MinLength(1) @MaxLength(120) name!: string;
  @IsOptional() @Matches(LABEL) region?: string;
  @IsOptional() @Matches(LABEL) plan?: string;
  @Transform(trimLower) @IsEmail() @MaxLength(254) ownerEmail!: string;
  @Transform(trim) @IsString() @MinLength(1) @MaxLength(120) ownerName!: string;
  @IsOptional() @IsString() @MaxLength(120) externalRef?: string;
  /** IANA name, such as America/Los_Angeles. */
  @IsOptional() @IsString() @MaxLength(64) timeZone?: string;
  /** State the org takes when setup finishes. Default `active`. */
  @IsOptional() @IsIn(['trial', 'active']) startState?: 'trial' | 'active';
}

/**
 * `PUT /orgs/:id/entitlement` replaces the whole entitlement. The
 * storage limit must be named (a number, or null for no limit) so a
 * forgotten field can never lift a limit by accident. Fields left out
 * are cleared, except the grace, which falls back to 5 percent.
 */
export class EntitlementDto {
  @IsDefined()
  @ValidateIf((_o, v) => v !== null)
  @IsInt()
  @Min(0)
  @Max(Number.MAX_SAFE_INTEGER)
  storageBytesLimit!: number | null;
  @IsOptional() @Matches(LABEL) planCode?: string | null;
  @IsOptional() @IsInt() @Min(0) @Max(100) storageGracePct?: number;
  @IsOptional() @IsInt() @Min(0) @Max(1000) maxConcurrentJobs?: number | null;
  @IsOptional() @IsInt() @Min(0) @Max(Number.MAX_SAFE_INTEGER) maxUploadBytes?: number | null;
  @IsOptional() @IsInt() @Min(0) @Max(100_000_000) aiMonthlyRequests?: number | null;
  /** Days of edit history to keep, 7 or more. Null or left out keeps all of it. */
  @IsOptional() @IsInt() @Min(7) @Max(36_500) historyRetentionDays?: number | null;
  @IsOptional() @IsObject() features?: Record<string, unknown>;
}

export class UpdateOrgDto {
  @IsOptional() @Transform(trim) @IsString() @MinLength(1) @MaxLength(120) name?: string;
  @IsOptional() @Matches(LABEL) plan?: string;
  @IsOptional() @Matches(LABEL) region?: string;
  @IsOptional() @IsString() @MaxLength(120) externalRef?: string;
  /**
   * The state to move to (RB-12). Only the moves in org-state.ts are
   * allowed; the answer is 409 `state_move_refused` for any other.
   * Never `provisioning`: setup sets that and ends it.
   */
  @IsOptional()
  @IsIn(['trial', 'active', 'read_only', 'suspended', 'deleting'])
  state?: 'trial' | 'active' | 'read_only' | 'suspended' | 'deleting';
  /** A short note on why the state changes, kept on the org. */
  @IsOptional() @IsString() @MaxLength(500) stateReason?: string;
}

/** The Keycloak subject of a login. */
export class LoginSubjectDto {
  @Transform(trim) @IsString() @Matches(/^[A-Za-z0-9-]{8,128}$/) subject!: string;
}

/** Turning a login off. `force` is needed when it would leave an organization with no admin who can get in. */
export class DeactivateLoginDto extends LoginSubjectDto {
  @IsOptional() @IsBoolean() force?: boolean;
}
