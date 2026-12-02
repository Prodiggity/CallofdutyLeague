-- League playoffs: the grand final (or the final, in single elimination) can be a longer series
-- than the other matches. NULL means it uses the event's normal best_of.
ALTER TABLE events ADD COLUMN final_best_of INTEGER;
