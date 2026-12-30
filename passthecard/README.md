# Pass the Card
Group cards: friends add messages by link; you print and mail the card. $14, US only.

## Put it online (Cloudflare)
Needs Node.js, a Cloudflare account and a Stripe account (owner 18+).

    npx wrangler login
    npx wrangler d1 create passthecard        # copy database_id into wrangler.toml
    npx wrangler d1 execute passthecard --remote --file=schema.sql
    openssl rand -base64 32                   # this is DATA_KEY; save a copy somewhere safe
    openssl rand -hex 32                      # this is ADMIN_TOKEN
    npx wrangler secret put DATA_KEY
    npx wrangler secret put ADMIN_TOKEN
    npx wrangler secret put STRIPE_SECRET_KEY # start with the sk_test_ key
    npx wrangler deploy

In Stripe, add a webhook endpoint `https://YOUR-SITE/api/stripe` for
`checkout.session.completed` and `checkout.session.async_payment_succeeded`, then:

    npx wrangler secret put STRIPE_WEBHOOK_SECRET

## Before real customers
- Place a test order with card 4242 4242 4242 4242 and check it appears at `/#/admin`.
- If sign-up fails with a CPU limit error, you need the Workers paid plan (password hashing is heavy).
- Add a privacy policy, refund terms and a contact address.
- There is no password reset yet (it needs an email service).
- Losing DATA_KEY makes stored messages and addresses unreadable.

## Fill orders
Open `/#/admin`, enter ADMIN_TOKEN, print, mail, then "Mark mailed".

## Test
    npm test    # Node 22.13+, no installs
