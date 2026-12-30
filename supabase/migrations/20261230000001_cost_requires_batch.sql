-- Migration: a cost price always belongs to a batch
--
-- Stock is costed from batches, so a cost on a product without one was never
-- used consistently. From now on:
-- 1. Setting products.cost_price creates an opening batch for every inventory
--    row of that product that has none. It holds the stock on hand, or no units
--    when the item is out of stock.
-- 2. Deleting a product's last remaining batch clears products.cost_price.
-- 3. Existing items with a cost but no batch get their opening batch here.
--
-- Stock quantities do not change. Requires 20261230000000.

BEGIN;

CREATE OR REPLACE FUNCTION public.create_opening_batch(p_inventory_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
DECLARE
  v_cost NUMERIC;
  v_standard INTEGER;
  v_closed INTEGER;
  v_open INTEGER;
  v_units INTEGER;
BEGIN
  -- Lock the row so two saves at once cannot both create a batch
  SELECT p.cost_price, COALESCE(i.standard_stock, 0),
         COALESCE(i.closed_bottles_stock, 0), COALESCE(i.open_bottles_stock, 0)
  INTO v_cost, v_standard, v_closed, v_open
  FROM inventory i JOIN products p ON p.id = i.product_id
  WHERE i.id = p_inventory_id
  FOR UPDATE OF i;

  IF COALESCE(v_cost, 0) <= 0
     OR EXISTS (SELECT 1 FROM batches WHERE inventory_id = p_inventory_id) THEN
    RETURN;
  END IF;

  -- Batches hold sealed bottles only; open ones are tracked separately
  v_units := CASE
    WHEN NOT is_lubricant_inventory(p_inventory_id) THEN v_standard
    WHEN v_closed > 0 THEN v_closed
    ELSE v_standard - v_open
  END;
  v_units := GREATEST(v_units, 0);

  INSERT INTO batches (inventory_id, cost_price, quantity_received, stock_remaining, purchase_date)
  VALUES (p_inventory_id, v_cost, v_units, v_units, NOW());
END;
$function$;

CREATE OR REPLACE FUNCTION public.create_batches_for_cost()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  PERFORM create_opening_batch(id) FROM inventory WHERE product_id = NEW.id;
  RETURN NULL;
END;
$function$;

CREATE OR REPLACE FUNCTION public.clear_cost_without_batches()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  UPDATE products p SET cost_price = NULL
  FROM inventory i
  WHERE i.id = OLD.inventory_id
    AND p.id = i.product_id
    AND p.cost_price IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM batches b JOIN inventory other ON other.id = b.inventory_id
      WHERE other.product_id = p.id
    );
  RETURN NULL;
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.create_opening_batch(uuid) FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS tr_create_batches_for_cost ON public.products;
CREATE TRIGGER tr_create_batches_for_cost
AFTER UPDATE OF cost_price ON public.products
FOR EACH ROW WHEN (NEW.cost_price > 0)
EXECUTE FUNCTION public.create_batches_for_cost();

DROP TRIGGER IF EXISTS tr_clear_cost_without_batches ON public.batches;
CREATE TRIGGER tr_clear_cost_without_batches
AFTER DELETE ON public.batches
FOR EACH ROW EXECUTE FUNCTION public.clear_cost_without_batches();

SELECT public.create_opening_batch(i.id)
FROM public.inventory i JOIN public.products p ON p.id = i.product_id
WHERE p.cost_price > 0
  AND NOT EXISTS (SELECT 1 FROM public.batches b WHERE b.inventory_id = i.id);

COMMIT;
