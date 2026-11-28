-- Service-only operations for the hosted review app. Browser capabilities have
-- their own namespace and cannot select a desktop workspace by name.
create function public.sponsoros_reviewer(p_operation text, p_token text default null,
    p_version bigint default null, p_state jsonb default null)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
    workspace_key text;
    saved sponsoros.workspace_state%rowtype;
begin
    if p_operation = 'seed' then
        return (select document from sponsoros.dataset where singleton);
    end if;
    if p_token is null or p_token !~ '^[0-9a-f]{64}$' then
        return jsonb_build_object('error', 'unauthorized');
    end if;
    workspace_key := 'hosted:' || encode(extensions.digest(p_token, 'sha256'), 'hex');
    if p_operation = 'load' then
        select * into saved from sponsoros.workspace_state where workspace = workspace_key;
        return jsonb_build_object('version', coalesce(saved.version, 0), 'state', coalesce(saved.payload, '{}'));
    end if;
    if p_operation <> 'save' or p_version is null or p_version < 0 or p_state is null
       or jsonb_typeof(p_state) <> 'object' or octet_length(p_state::text) > 524288 then
        return jsonb_build_object('error', 'invalid_request');
    end if;
    if p_version = 0 then
        insert into sponsoros.workspace_state(workspace) values (workspace_key) on conflict do nothing;
    end if;
    update sponsoros.workspace_state set version = version + 1, payload = p_state, updated_at = now()
    where workspace = workspace_key and version = p_version returning * into saved;
    if not found then return jsonb_build_object('error', 'conflict'); end if;
    return jsonb_build_object('version', saved.version);
end;
$$;
revoke all on function public.sponsoros_reviewer(text,text,bigint,jsonb) from public, anon, authenticated;
grant execute on function public.sponsoros_reviewer(text,text,bigint,jsonb) to service_role;
