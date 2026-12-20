import { z } from 'zod';

const RFC3339_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

/** RFC 3339 date-time string accepted by OpenAPI format: date-time. */
export const Rfc3339Schema = z
  .string()
  .regex(RFC3339_PATTERN, 'Expected RFC 3339 date-time')
  .refine((value) => !Number.isNaN(Date.parse(value)), 'Expected a valid date-time');

export const MetadataSchema = z
  .record(z.string(), z.string().max(4096))
  .refine((value) => Object.keys(value).length <= 100, 'Metadata supports at most 100 keys');

const HOSTNAME_PATTERN =
  /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;

/** Exact outbound hostname; no scheme, port, path, or wildcard. */
export const DomainNameSchema = z
  .string()
  .max(253)
  .regex(HOSTNAME_PATTERN, 'Expected a hostname without scheme, port, path, or wildcard');

export const NetworkPolicySchema = z.strictObject({
  domains: z
    .array(DomainNameSchema)
    .max(100)
    .refine((domains) => new Set(domains).size === domains.length, 'Domains must be unique')
    .default([]),
});

export const ModelRefSchema = z.string().regex(/^[^/]+\/[^/]+$/, 'Expected provider/model');
