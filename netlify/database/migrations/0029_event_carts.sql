-- The number of carts available for an event (December 2026, the owner asked). Empty means no limit.
-- Carts taken are the members playing with a cart plus the guests with one. Once every cart is taken, a member can't
-- ask for one (someone who already has one keeps it); organisers can still give anyone a cart, even over the number.
-- Never edit this file once it has been applied: add a new numbered migration instead.

ALTER TABLE games ADD COLUMN max_carts INTEGER CHECK (max_carts BETWEEN 0 AND 200);
