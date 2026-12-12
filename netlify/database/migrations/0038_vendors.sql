-- Vendors (December 2026, the owner asked): the businesses and people the club pays, kept by the admin on the Admin
-- screen. Money out offers their names for "Paid to", but any name can still be typed there: a payment isn't tied to a
-- vendor. The GST number is for the GST return later (stage 6 of the club finances).
CREATE TABLE vendors (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  address TEXT NOT NULL DEFAULT '' CHECK (char_length(address) <= 200),
  location TEXT NOT NULL DEFAULT '' CHECK (char_length(location) <= 60),
  contact_name TEXT NOT NULL DEFAULT '' CHECK (char_length(contact_name) <= 80),
  contact_number TEXT NOT NULL DEFAULT '' CHECK (char_length(contact_number) <= 30),
  gst_number TEXT NOT NULL DEFAULT '' CHECK (char_length(gst_number) <= 15),
  created_by INTEGER REFERENCES members(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by INTEGER REFERENCES members(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- One vendor a name, whatever its capitals
CREATE UNIQUE INDEX vendors_name ON vendors (LOWER(name));
