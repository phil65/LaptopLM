-- Rows written before the jsonb column type passed values through (src/lib/db/schema.ts)
-- hold their JSON as a JSON string ("{\"a\":1}"). None of these columns stores a string
-- on purpose, so every string is such a row: its text is the JSON it should have held.
UPDATE "job" SET "payload" = ("payload" #>> '{}')::jsonb WHERE jsonb_typeof("payload") = 'string';
--> statement-breakpoint
UPDATE "notebook" SET "suggested_questions" = ("suggested_questions" #>> '{}')::jsonb WHERE jsonb_typeof("suggested_questions") = 'string';
--> statement-breakpoint
UPDATE "source" SET "topics" = ("topics" #>> '{}')::jsonb WHERE jsonb_typeof("topics") = 'string';
--> statement-breakpoint
UPDATE "source" SET "suggested_questions" = ("suggested_questions" #>> '{}')::jsonb WHERE jsonb_typeof("suggested_questions") = 'string';
