-- Brand / offer landing pages built in the dashboard and rendered by the customer app.
CREATE TABLE IF NOT EXISTS promo_pages (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug          VARCHAR(60) NOT NULL UNIQUE,
  title         VARCHAR(80) NOT NULL,
  accent        VARCHAR(9)  NOT NULL DEFAULT '#FFC400',
  blocks        JSONB       NOT NULL DEFAULT '[]'::jsonb,
  published     JSONB,
  published_at  TIMESTAMPTZ,
  updated_by    UUID,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- The first design ships live, so the page exists as soon as this is deployed.
WITH seed AS (SELECT $json$[
  {
    "type": "hero",
    "id": "hero",
    "eyebrow": "APPLE STORE",
    "title": "Apple Days",
    "highlight": "Up to 50% off",
    "subtitle": "iPhone, AirPods, Watch & Mac. New, open-box and certified pre-owned.",
    "imageUrl": "/promo-assets/apple-days-hero.jpg",
    "gradient": [
      "#00103D",
      "#011652",
      "#02266E"
    ],
    "endsAt": "2026-12-31T23:59:59+05:30",
    "ctaLabel": "Shop all deals",
    "ctaTarget": "#grid"
  },
  {
    "type": "offerStrip",
    "id": "offers",
    "items": [
      {
        "title": "Sell your old phone",
        "subtitle": "Instant value",
        "icon": "asset:assets/exchange/swap.png",
        "link": "/sell"
      },
      {
        "title": "Dealkr Assured",
        "subtitle": "Quality checked",
        "icon": "asset:assets/cart/verified.png"
      },
      {
        "title": "Fast delivery",
        "subtitle": "Near you",
        "icon": "asset:assets/cart/van.png"
      }
    ]
  },
  {
    "type": "heroDeal",
    "id": "deal",
    "title": "Deal of the day",
    "tagline": "Pro camera. Titanium design.",
    "productId": "5438a577-0eea-48c9-8223-b27c8d154424",
    "source": {
      "query": "apple"
    },
    "endsAt": "2026-12-31T23:59:59+05:30"
  },
  {
    "type": "rail",
    "id": "iphones",
    "title": "Latest iPhones",
    "subtitle": "Brand new, sealed box",
    "source": {
      "query": "apple"
    },
    "filter": {
      "match": [
        "iphone"
      ],
      "exclude": [
        "adapter",
        "charger",
        "glass",
        "cover",
        "cable"
      ],
      "conditions": [
        "NEW"
      ]
    }
  },
  {
    "type": "rail",
    "id": "audio",
    "title": "AirPods & Watch",
    "source": {
      "query": "apple"
    },
    "filter": {
      "match": [
        "airpods",
        "watch"
      ],
      "exclude": [
        "adapter",
        "charger",
        "glass",
        "cover",
        "cable"
      ]
    }
  },
  {
    "type": "rail",
    "id": "preowned",
    "title": "Save more on pre-owned",
    "subtitle": "Checked by Dealkr shops",
    "tint": "#FFF6D6",
    "source": {
      "query": "apple"
    },
    "filter": {
      "conditions": [
        "REFURBISHED",
        "OPEN_BOX",
        "USED"
      ],
      "inStockOnly": true
    }
  },
  {
    "type": "grid",
    "id": "grid",
    "title": "All Apple deals",
    "source": {
      "query": "apple"
    },
    "chips": [
      {
        "label": "All"
      },
      {
        "label": "iPhone",
        "match": [
          "iphone"
        ],
        "exclude": [
          "adapter",
          "charger",
          "glass",
          "cover",
          "cable"
        ]
      },
      {
        "label": "AirPods",
        "match": [
          "airpods"
        ],
        "exclude": [
          "adapter",
          "charger",
          "glass",
          "cover",
          "cable"
        ]
      },
      {
        "label": "Watch",
        "match": [
          "watch"
        ]
      },
      {
        "label": "Mac",
        "match": [
          "macbook"
        ]
      },
      {
        "label": "Chargers",
        "match": [
          "adapter",
          "charger"
        ]
      },
      {
        "label": "Pre-owned",
        "conditions": [
          "REFURBISHED",
          "OPEN_BOX",
          "USED"
        ]
      }
    ]
  }
]$json$::jsonb AS blocks)
INSERT INTO promo_pages (slug, title, accent, blocks, published, published_at)
SELECT 'apple-days', 'Apple Days', '#FFC400', blocks,
       jsonb_build_object('title', 'Apple Days', 'accent', '#FFC400', 'blocks', blocks), NOW()
  FROM seed
ON CONFLICT (slug) DO NOTHING;
