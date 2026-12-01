-- Rows written before the jsonb column type passed values through (src/lib/db/schema.ts)
-- hold their JSON as a JSON string ("{\"a\":1}"). None of these columns stores a string
-- on purpose, so a string's text is the object or array the row should have held. A text
-- that isn't one, or that jsonb refuses (a \u0000 escape: jsonb has no NUL), stays as it
-- is, instead of failing the migration; the column type still reads it (fromDriver).
CREATE FUNCTION pg_temp.laptoplm_unwrap_jsonb(value jsonb) RETURNS jsonb
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  inner_value jsonb;
BEGIN
  IF jsonb_typeof(value) <> 'string' THEN
    RETURN value;
  END IF;
  inner_value := (value #>> '{}')::jsonb;
  IF jsonb_typeof(inner_value) IN ('object', 'array') THEN
    RETURN inner_value;
  END IF;
  RETURN value;
EXCEPTION WHEN others THEN
  RETURN value;
END
$$;
--> statement-breakpoint
UPDATE "job" SET "payload" = pg_temp.laptoplm_unwrap_jsonb("payload") WHERE jsonb_typeof("payload") = 'string';
--> statement-breakpoint
UPDATE "notebook" SET "suggested_questions" = pg_temp.laptoplm_unwrap_jsonb("suggested_questions") WHERE jsonb_typeof("suggested_questions") = 'string';
--> statement-breakpoint
UPDATE "source" SET "topics" = pg_temp.laptoplm_unwrap_jsonb("topics"), "suggested_questions" = pg_temp.laptoplm_unwrap_jsonb("suggested_questions") WHERE jsonb_typeof("topics") = 'string' OR jsonb_typeof("suggested_questions") = 'string';
--> statement-breakpoint
DROP FUNCTION pg_temp.laptoplm_unwrap_jsonb(jsonb);
