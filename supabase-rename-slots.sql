-- Slot naming: TD-001 Consumables, TD-002/003 Tools
update tools set name = 'Consumables', icon = '📦', location = coalesce(nullif(location,''), 'Slot 1 — Consumable')
  where id = 'TD-001';
update tools set name = 'Screwdriver', icon = '🔧', location = coalesce(nullif(location,''), 'Slot 2 — Tool')
  where id = 'TD-002';
update tools set name = 'Hammer', icon = '🔨', location = coalesce(nullif(location,''), 'Slot 3 — Tool')
  where id = 'TD-003';

-- If TD-001 was left locked as inuse from old firmware, free it
update tools set status = 'available', logged_to = null, borrowed_at = null, borrowed_card_uid = null
  where id = 'TD-001' and status in ('inuse','overdue');
