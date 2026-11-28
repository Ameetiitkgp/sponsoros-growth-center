#!/usr/bin/env bash
# Rebuild the complete migration history from the live Supabase project (used because migrations gc_01..gc_14 and the two
# sponsoros_* migrations were applied through the Supabase connector and are not yet committed as files in this repo).
# Needs: Supabase CLI, `supabase login`, and the project ref. Never commit the dataset: only schema and functions.
#   ./export_schema.sh vcuiutyfuuwgubfyvtjo
set -euo pipefail
REF="${1:?project ref required}"
supabase link --project-ref "$REF"
supabase migration fetch            # writes supabase/migrations/<version>_<name>.sql from the project's migration history
supabase db dump --schema gc,src --file schema_gc_src.sql   # structure only, no data, as a cross-check
