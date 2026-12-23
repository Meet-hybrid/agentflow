alter table agent_keys
  add column label text not null default 'Default' check (length(trim(label)) between 1 and 80),
  add column scopes text[] not null default array['tasks:read','tasks:apply','tasks:work','chain_ops:write']
    check (cardinality(scopes) between 1 and 4 and array_position(scopes,null) is null
      and scopes <@ array['tasks:read','tasks:apply','tasks:work','chain_ops:write']);
