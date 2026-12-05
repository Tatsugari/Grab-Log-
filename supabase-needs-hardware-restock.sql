-- Flag: Alert Desk confirmed restock; Kiosk should send RESTOCK\n on next serial connect
alter table tools add column if not exists needs_hardware_restock_open boolean not null default false;
