-- Evidence is per waiting order. Eligible routes can differ within one cell.
ALTER TABLE dispatch_jobs ADD COLUMN last_incompatible_at timestamptz;
