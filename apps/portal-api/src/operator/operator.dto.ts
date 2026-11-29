// SPDX-License-Identifier: AGPL-3.0-or-later
import { Transform } from 'class-transformer';
import {
  IsEmail,
  IsIn,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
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
  @IsOptional() @IsIn(['trial', 'active', 'read_only', 'suspended', 'deleting'])
  state?: 'trial' | 'active' | 'read_only' | 'suspended' | 'deleting';
  /** A short note on why the state changes, kept on the org. */
  @IsOptional() @IsString() @MaxLength(500) stateReason?: string;
}
