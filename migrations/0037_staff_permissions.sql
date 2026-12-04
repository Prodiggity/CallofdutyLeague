-- Admin permissions for Staff roles. The site owner ticks which admin powers each Staff role has
-- (Admin page, Permissions tab), stored as ",ban,permaban,reports,". Full admins (users.is_admin)
-- keep every power as before; staff only get what their role allows.
ALTER TABLE staff_roles ADD COLUMN permissions TEXT NOT NULL DEFAULT '';
