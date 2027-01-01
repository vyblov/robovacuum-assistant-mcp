-- How many tries of the dry clean instead of this scheduled clean failed while another one could follow. Three are the most.
-- Before, the number stood in "detail", which the history shows: that column is for words.
ALTER TABLE slots ADD COLUMN tries INTEGER NOT NULL DEFAULT 0;
UPDATE slots SET tries = CAST(detail AS INTEGER), detail = NULL WHERE outcome IN ('retry', 'starting') AND detail IS NOT NULL;
