-- Rollback for gc_27. Deploy the previous edge function first (it calls gc.bootstrap directly), then run this.
do $$ declare t text; begin
  foreach t in array array['activations','brands','campaigns','contacts','event','interactions','opportunities','opportunity_history',
                           'qualification_history','rules','settings_default','targets','team'] loop
    execute format('drop trigger if exists bootstrap_cache_clear on gc.%I', t);
  end loop;
end $$;
drop function if exists gc.bootstrap_cached(text, date, integer);
drop function if exists gc.take_slot(text, integer, integer);
drop function if exists gc._pristine(text);
drop function if exists gc._logic_version();
drop function if exists gc._bootstrap_cache_clear();
drop table if exists gc.bootstrap_cache;
