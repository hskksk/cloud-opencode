import { z } from 'zod';

// Patterns mirroring docs/openapi.yaml and docs/design/data-model.md §6.1.
export const SESSION_ID_PATTERN = /^ses_[A-Za-z0-9]+$/;
export const TURN_ID_PATTERN = /^trn_[A-Za-z0-9]+$/;
export const RUNTIME_ID_PATTERN = /^rtm_[A-Za-z0-9]+$/;
export const VOLUME_ID_PATTERN = /^vol_[A-Za-z0-9]+$/;
export const MESSAGE_ID_PATTERN = /^msg_[A-Za-z0-9]+$/;
export const OPERATION_ID_PATTERN = /^op_[A-Za-z0-9]+$/;
export const API_KEY_ID_PATTERN = /^key_[A-Za-z0-9]+$/;

export const SessionIdSchema = z.string().regex(SESSION_ID_PATTERN).brand<'SessionId'>();
export const TurnIdSchema = z.string().regex(TURN_ID_PATTERN).brand<'TurnId'>();
export const RuntimeIdSchema = z.string().regex(RUNTIME_ID_PATTERN).brand<'RuntimeId'>();
export const VolumeIdSchema = z.string().regex(VOLUME_ID_PATTERN).brand<'VolumeId'>();
export const MessageIdSchema = z.string().regex(MESSAGE_ID_PATTERN).brand<'MessageId'>();
export const OperationIdSchema = z.string().regex(OPERATION_ID_PATTERN).brand<'OperationId'>();
export const ApiKeyIdSchema = z.string().regex(API_KEY_ID_PATTERN).brand<'ApiKeyId'>();

// OpenCode owns its own event IDs and session IDs; they are not our prefixed namespaces.
export const OpencodeSessionIdSchema = z.string().min(1).max(256);
export const EventIdSchema = z.string().min(1).max(256).brand<'EventId'>();

// Owner IDs are stored in Supabase and are not minted by the public API.
export const OwnerIdSchema = z.string().min(1).max(128).brand<'OwnerId'>();

export type SessionId = z.infer<typeof SessionIdSchema>;
export type TurnId = z.infer<typeof TurnIdSchema>;
export type RuntimeId = z.infer<typeof RuntimeIdSchema>;
export type VolumeId = z.infer<typeof VolumeIdSchema>;
export type MessageId = z.infer<typeof MessageIdSchema>;
export type OperationId = z.infer<typeof OperationIdSchema>;
export type ApiKeyId = z.infer<typeof ApiKeyIdSchema>;
export type OpencodeSessionId = z.infer<typeof OpencodeSessionIdSchema>;
export type EventId = z.infer<typeof EventIdSchema>;
export type OwnerId = z.infer<typeof OwnerIdSchema>;
