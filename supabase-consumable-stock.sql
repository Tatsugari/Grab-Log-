-- TD-001 consumable stock (1 = available to borrow, 0 = empty)
alter table tools add column if not exists stock integer not null default 1;
alter table tools add column if not exists needs_hardware_restock_open boolean not null default false;

-- Seed Slot 1
update tools set stock = 1, status = 'available' where id = 'TD-001' and (stock is null or status = 'available');
update tools set stock = 0 where id = 'TD-001' and status in ('needsrestock', 'restockrequested');
