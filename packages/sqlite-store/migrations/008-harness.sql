-- interruptRef(attemptId) already addresses current_rows by its (domain, id)
-- primary key. Keep the assigned migration number and existing storage format.
PRAGMA user_version = 8;
