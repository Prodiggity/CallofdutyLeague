-- Home page banners can sit in a column on the left or the right of the home page content.
-- Every existing banner stays on the left.
ALTER TABLE home_banners ADD COLUMN side TEXT NOT NULL DEFAULT 'left' CHECK (side IN ('left','right'));
CREATE INDEX home_banners_side ON home_banners(side, position, id);
