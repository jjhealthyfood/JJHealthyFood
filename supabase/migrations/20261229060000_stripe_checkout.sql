-- Apply before enabling Stripe. Only the server can create/settle checkout drafts.
-- The existing discount editor supports 5–50%, but the old DB check only
-- allowed 5/10%. Align it before accepting a payment for a discounted order.
alter table public.pedidos drop constraint if exists pedidos_descuento_pct_check;
alter table public.pedidos add constraint pedidos_descuento_pct_check check (descuento_pct between 0 and 100);
alter table public.pedidos add column stripe_session_id text unique;
alter table public.pedidos add column stripe_paid_at timestamptz;
alter table public.pedidos add constraint stripe_payment_pair check (
  (stripe_session_id is null) = (stripe_paid_at is null)
);

create table public.stripe_checkout_drafts (
  id uuid primary key default gen_random_uuid(),
  pedido jsonb not null,
  comidas jsonb not null,
  amount_cents integer not null check (amount_cents >= 50),
  expires_at timestamptz not null,
  session_id text unique,
  paid_at timestamptz,
  created_at timestamptz not null default now()
);
alter table public.stripe_checkout_drafts enable row level security;
revoke all on public.stripe_checkout_drafts from public, anon, authenticated;
grant select, insert, update, delete on public.stripe_checkout_drafts to service_role;

-- Prevent clients (and ordinary dashboard updates) from forging a payment
-- or editing the total of a Stripe-paid order. Service role alone records payment.
create function public.proteger_pago_stripe() returns trigger
language plpgsql set search_path = public as $$
begin
  if current_user in ('anon', 'authenticated') then
    if tg_op = 'INSERT' then
      if new.stripe_session_id is not null or new.stripe_paid_at is not null then
        raise exception 'Stripe payment fields are server-managed';
      end if;
    elsif new.stripe_session_id is distinct from old.stripe_session_id
      or new.stripe_paid_at is distinct from old.stripe_paid_at
      or (old.stripe_paid_at is not null and new.precio_total is distinct from old.precio_total) then
      raise exception 'Stripe payment fields and paid total are server-managed';
    end if;
  end if;
  return new;
end;
$$;
create trigger proteger_pago_stripe before insert or update on public.pedidos
for each row execute function public.proteger_pago_stripe();

-- Include active checkout reservations in capacity checks.
create or replace function public.contar_comidas_fin_de_semana(p_fecha_domingo date)
returns integer language sql security definer set search_path = public as $$
  select (
    (select count(*) from public.comidas_pedido c join public.pedidos p on p.id = c.pedido_id
      where p.fecha_entrega in (p_fecha_domingo, p_fecha_domingo + 1))
    + coalesce((select sum(jsonb_array_length(d.comidas)) from public.stripe_checkout_drafts d
      where d.paid_at is null and d.expires_at > now()
      and (d.pedido->>'fecha_entrega')::date in (p_fecha_domingo, p_fecha_domingo + 1)), 0)
  )::integer;
$$;

create function public.reservar_checkout_stripe(
  p_id uuid, p_pedido jsonb, p_comidas jsonb, p_amount_cents integer, p_expires_at timestamptz
) returns void language plpgsql set search_path = public as $$
declare
  domingo date := (p_pedido->>'fecha_entrega')::date -
    case when p_pedido->>'dia_entrega' = 'lunes' then 1 else 0 end;
  limite integer;
begin
  perform pg_advisory_xact_lock(hashtext(domingo::text));
  select valor::integer into limite from public.configuracion where clave = 'limite_comidas_semana';
  if coalesce(limite, 0) > 0 and
    public.contar_comidas_fin_de_semana(domingo) + jsonb_array_length(p_comidas) > limite then
    raise exception 'CAPACITY_REACHED';
  end if;
  insert into public.stripe_checkout_drafts(id,pedido,comidas,amount_cents,expires_at)
  values(p_id,p_pedido,p_comidas,p_amount_cents,p_expires_at);
end;
$$;
revoke execute on function public.reservar_checkout_stripe(uuid,jsonb,jsonb,integer,timestamptz) from public, anon, authenticated;
grant execute on function public.reservar_checkout_stripe(uuid,jsonb,jsonb,integer,timestamptz) to service_role;

-- Atomic and idempotent: a completed payment creates exactly one order.
create function public.confirmar_checkout_stripe(p_id uuid,p_session_id text,p_amount_cents integer)
returns uuid language plpgsql set search_path = public as $$
declare
  d public.stripe_checkout_drafts%rowtype;
  momento timestamptz := now();
begin
  select * into d from public.stripe_checkout_drafts where id = p_id for update;
  if not found or d.session_id is distinct from p_session_id or d.amount_cents <> p_amount_cents then
    raise exception 'Stripe checkout does not match reservation';
  end if;
  if d.paid_at is not null then return d.id; end if;
  insert into public.pedidos(
    id,clienta_id,dia_entrega,fecha_entrega,modo,precio_total,notas,tipo_entrega,
    sede_nombre,sede_direccion,direccion_entrega,descuento_pct,codigo_descuento,stripe_session_id,stripe_paid_at
  ) values (
    d.id,(d.pedido->>'clienta_id')::uuid,d.pedido->>'dia_entrega',(d.pedido->>'fecha_entrega')::date,
    d.pedido->>'modo',d.amount_cents::numeric/100,d.pedido->>'notas',d.pedido->>'tipo_entrega',
    d.pedido->>'sede_nombre',d.pedido->>'sede_direccion',d.pedido->>'direccion_entrega',
    (d.pedido->>'descuento_pct')::smallint,d.pedido->>'codigo_descuento',p_session_id,momento
  );
  insert into public.comidas_pedido(
    pedido_id,numero_comida,proteina,carbohidrato,vegetal,extra,gramos_proteina,
    gramos_carbohidrato,precio,es_desayuno,comentario
  ) select d.id,c.numero_comida,c.proteina,c.carbohidrato,c.vegetal,c.extra,c.gramos_proteina,
     c.gramos_carbohidrato,c.precio,c.es_desayuno,c.comentario
  from jsonb_to_recordset(d.comidas) as c(
    numero_comida smallint,proteina text,carbohidrato text,vegetal text,extra text,
    gramos_proteina numeric,gramos_carbohidrato numeric,precio numeric,es_desayuno boolean,comentario text
  );
  update public.stripe_checkout_drafts set paid_at = momento, pedido = '{}'::jsonb, comidas = '[]'::jsonb where id = d.id;
  return d.id;
end;
$$;
revoke execute on function public.confirmar_checkout_stripe(uuid,text,integer) from public, anon, authenticated;
grant execute on function public.confirmar_checkout_stripe(uuid,text,integer) to service_role;
