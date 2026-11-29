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
  /** Only `trial` and `active`, and only between each other, for now. */
  @IsOptional() @IsIn(['trial', 'active']) state?: 'trial' | 'active';
}
