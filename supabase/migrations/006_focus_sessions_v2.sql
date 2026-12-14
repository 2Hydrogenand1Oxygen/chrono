-- Migration 006: Focus Sessions V2 Support (Backward-Compatible)
-- Adds optional JSONB columns for Focus Sessions V2 preferences and interval accounting metadata.
-- Existing rows and legacy clients continue to function without changes.

ALTER TABLE public.user_preferences
    ADD COLUMN IF NOT EXISTS focus_settings JSONB;

ALTER TABLE public.sessions
    ADD COLUMN IF NOT EXISTS focus_metadata JSONB;
