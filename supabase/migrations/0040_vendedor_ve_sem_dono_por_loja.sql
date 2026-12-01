-- Vendedor enxergar conversa e lead SEM dono passa a ser escolha de cada loja.
--
-- Até aqui a regra era uma só para todas: o vendedor vê o que é dele OU o que
-- está sem dono. Há loja que quer assim (o vendedor pega o lead que ninguém
-- atendeu) e há loja em que o vendedor deve ver só o que é dele -- o que está
-- sem dono fica com o admin até o rodízio entregar.
--
-- O padrão continua "vê" (true), então nenhuma loja muda até ser desligada.
-- Admin vê tudo, como sempre.

alter table public.whatsapp_instances
  add column if not exists vendedor_ve_sem_dono boolean not null default true;

create or replace function public.vendedor_ve_sem_dono()
returns boolean
language sql
stable
security definer
set search_path to 'public'
as $$
  select coalesce(
    (select w.vendedor_ve_sem_dono
       from public.whatsapp_instances w
      where w.id = public.current_instance_id()),
    true
  )
$$;

-- Mesmas regras de antes; só o "sem dono" passa a depender da loja.
-- Tudo em (select ...) para o Postgres calcular uma vez por consulta (ver 0030).

alter policy conversations_rw on public.conversations using (
  instance_id = (select public.current_instance_id())
  and (
    (select public.is_admin())
    or assigned_to = (select auth.uid())
    or (assigned_to is null and (select public.vendedor_ve_sem_dono()))
  )
);

alter policy leads_rw on public.leads using (
  instance_id = (select public.current_instance_id())
  and (
    (select public.is_admin())
    or assigned_to = (select auth.uid())
    or (assigned_to is null and (select public.vendedor_ve_sem_dono()))
  )
);

alter policy messages_rw on public.messages using (
  instance_id = (select public.current_instance_id())
  and (
    (select public.is_admin())
    or exists (
      select 1 from public.conversations c
       where c.id = messages.conversation_id
         and (
           c.assigned_to = (select auth.uid())
           or (c.assigned_to is null and (select public.vendedor_ve_sem_dono()))
         )
    )
  )
);

alter policy contacts_rw on public.contacts using (
  instance_id = (select public.current_instance_id())
  and (
    (select public.is_admin())
    or exists (
      select 1 from public.conversations c
       where c.contact_id = contacts.id
         and (
           c.assigned_to = (select auth.uid())
           or (c.assigned_to is null and (select public.vendedor_ve_sem_dono()))
         )
    )
    or exists (
      select 1 from public.leads l
       where l.contact_id = contacts.id
         and (
           l.assigned_to = (select auth.uid())
           or (l.assigned_to is null and (select public.vendedor_ve_sem_dono()))
         )
    )
  )
);

alter policy tasks_rw on public.tasks using (
  exists (
    select 1 from public.leads l
     where l.id = tasks.lead_id
       and (
         (select public.is_admin())
         or l.assigned_to = (select auth.uid())
         or (l.assigned_to is null and (select public.vendedor_ve_sem_dono()))
       )
  )
  or exists (select 1 from public.contacts c where c.id = tasks.contact_id)
  or (
    lead_id is null
    and contact_id is null
    and (
      assigned_to = (select auth.uid())
      or (
        assigned_to is null
        and (select public.is_admin())
        and exists (
          select 1 from public.profiles p
           where p.id = tasks.created_by
             and p.instance_id = (select public.current_instance_id())
        )
      )
    )
  )
);
