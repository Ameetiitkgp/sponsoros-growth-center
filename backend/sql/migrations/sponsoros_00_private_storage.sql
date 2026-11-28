create schema sponsoros;
create extension if not exists pgcrypto with schema extensions;

create table sponsoros.dataset (
    singleton boolean primary key default true check (singleton),
    document jsonb not null
);

create table sponsoros.access_keys (
    key_hash text primary key check (key_hash ~ '^[0-9a-f]{64}$'),
    created_at timestamptz not null default now()
);

create table sponsoros.workspace_state (
    workspace text primary key,
    version bigint not null default 0 check (version >= 0),
    payload jsonb not null default '{}',
    updated_at timestamptz not null default now()
);

alter table sponsoros.dataset enable row level security;
alter table sponsoros.access_keys enable row level security;
alter table sponsoros.workspace_state enable row level security;
revoke all on schema sponsoros from public, anon, authenticated;
grant usage on schema sponsoros to service_role;
grant select on sponsoros.dataset, sponsoros.access_keys to service_role;
grant select, insert, update on sponsoros.workspace_state to service_role;

create function public.sponsoros_storage(
    p_key text,
    p_operation text,
    p_workspace text default null,
    p_version bigint default null,
    p_payload jsonb default null
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
    v_state sponsoros.workspace_state%rowtype;
    v_document jsonb;
begin
    if p_key is null or p_key !~ '^[0-9a-f]{64}$' or not exists (
        select 1 from sponsoros.access_keys
        where key_hash = encode(extensions.digest(p_key, 'sha256'), 'hex')
    ) then
        return jsonb_build_object('error', 'unauthorized');
    end if;

    if p_operation = 'seed' then
        select document into v_document from sponsoros.dataset where singleton;
        if v_document is null then
            return jsonb_build_object('error', 'seed_unavailable');
        end if;
        return jsonb_build_object('seed', v_document);
    end if;

    if p_workspace is null or char_length(p_workspace) not between 1 and 200 then
        return jsonb_build_object('error', 'invalid_workspace');
    end if;
    if p_operation = 'load' then
        select * into v_state from sponsoros.workspace_state where workspace = p_workspace;
        return jsonb_build_object('version', coalesce(v_state.version, 0), 'state', coalesce(v_state.payload, '{}'));
    end if;
    if p_operation <> 'save' or p_version is null or p_version < 0 or p_payload is null
        or jsonb_typeof(p_payload) <> 'object' then
        return jsonb_build_object('error', 'invalid_operation');
    end if;

    if p_version = 0 then
        insert into sponsoros.workspace_state (workspace) values (p_workspace) on conflict (workspace) do nothing;
    end if;
    update sponsoros.workspace_state
    set payload = p_payload, version = version + 1, updated_at = now()
    where workspace = p_workspace and version = p_version
    returning * into v_state;
    if not found then
        return jsonb_build_object('error', 'conflict');
    end if;
    return jsonb_build_object('version', v_state.version);
end;
$$;

revoke execute on function public.sponsoros_storage(text, text, text, bigint, jsonb)
    from public, anon, authenticated;
grant execute on function public.sponsoros_storage(text, text, text, bigint, jsonb)
    to service_role;
