create table fee_sponsors (
  sponsor text not null,
  beneficiary text not null,
  budget bigint not null check (budget > 0),
  spent bigint not null default 0 check (spent >= 0),
  reserved bigint not null default 0 check (reserved >= 0),
  check (spent + reserved <= budget),
  primary key (sponsor, beneficiary)
);

alter table chain_ops
  add column fee_sponsor text,
  add column fee_beneficiary text,
  add column fee_reserved bigint,
  add column broadcast_hash text,
  add column broadcast_xdr text,
  add foreign key (fee_sponsor, fee_beneficiary) references fee_sponsors(sponsor, beneficiary);
