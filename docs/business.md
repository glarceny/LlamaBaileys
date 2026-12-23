# Business

Business features live in `lib/Socket/business.js` (catalog, products, profile)
and `lib/Utils/chat-assignment.js` + `lib/Socket/chats.js` (agent assignment).

## Catalog

```js
const { products, nextPageCursor } = await sock.getCatalog({ limit: 10 })
const page2 = await sock.getCatalog({ limit: 10, cursor: nextPageCursor })
// inspect another business:
const other = await sock.getCatalog({ jid: '1234567890@s.whatsapp.net' })
```

`jid` defaults to your own account (its LID when known). Each product is
`{ id, imageUrls, reviewStatus, availability, name, retailerId, url, description, price, currency, isHidden }`.
Both queries go through MEX (`QueryIds.CATALOG` / `CATALOG_COLLECTIONS`), like
WA Web; the old `w:biz:catalog` IQ is no longer answered by the server.

## Collections

```js
const { collections } = await sock.getCollections()
// [{ id, name, products, status }]
```

`getCollections(jid?, limit = 51)` fetches collections and their products.

## Orders

```js
const details = await sock.getOrderDetails(orderId, tokenBase64)
// { price: { total, currency }, products: [{ id, name, imageUrl, price, currency, quantity }] }
```

## Products

```js
const product = await sock.productCreate({
  name: 'Shirt',
  description: 'cotton',
  retailerId: 'sku-1',
  price: 20000,
  currency: 'IDR',
  originCountryCode: 'ID',
  isHidden: false,
  images: [{ url: './shirt.jpg' }]
})

await sock.productUpdate(product.id, { name: 'Shirt v2', price: 22000 })
const { deleted } = await sock.productDelete([product.id])
```

- Product fields: `name`, `description`, `retailerId`, `images`, `price`,
  `currency`, `originCountryCode` (undefined means `COUNTRY_ORIGIN_EXEMPT`),
  `isHidden`.
- Images are uploaded automatically when they are not already hosted on
  `.whatsapp.net` (media type `product-catalog-image`).
- The mutations use Facebook's GraphQL API with a business access token
  (`QueryIds.CATALOG_ADD_PRODUCT`, `CATALOG_EDIT_PRODUCT`,
  `CATALOG_DELETE_PRODUCT`), as WA Web does. The token is fetched on first use
  through a silent nonce request and the `wa_ad_account_nonce` business
  notification, and refreshed once if the server rejects it.

## Catalog image uploads

`uploadingNecessaryImages` streams each catalog image through a SHA-256 hasher
into a temp file with `stream/promises` `pipeline` instead of writing blocks
by hand. The temp file is always removed in a `finally` (an `ENOENT` is
ignored), so a failed upload no longer leaves the file behind.

## Business profile

```js
const profile = await sock.getBusinessProfile(jid)
// { wid, address, description, website: [], email, category,
//   business_hours: { timezone, business_config } }

await sock.updateBusinessProfile({
  address: 'Jl. Example 1',
  email: 'hi@example.com',
  description: 'We sell things',
  websites: ['https://example.com'],
  hours: {
    timezone: 'Asia/Jakarta',
    days: [{ day: 'MONDAY', mode: 'specific_hours', openTimeInMinutes: 540, closeTimeInMinutes: 1020 }]
  }
})
// updateBussinesProfile is the original spelling and still exported

const photoId = await sock.updateCoverPhoto(imageBuffer) // returns the fbid
await sock.removeCoverPhoto(photoId)
```

`updateCoverPhoto` uploads the image as `biz-cover-photo` and then sets it on the profile.

## Chat assignment (WhatsApp Business agents)

```js
const agents = await sock.getAgents()
const agent = await sock.getChatAssignment(chatJid)
const chats = await sock.getAssignedChats(agent) // agent object or id

await sock.assignChat(chatJid, agent)   // assign or transfer
await sock.unassignChat(chatJid)        // explicit empty agent id
```

- Assignments are read from app-state (`regular` collection). If the state was
  not synchronised yet, the socket resyncs it; if it still is not complete it
  throws a 409 `HttpError`.
- `getChatAssignment` returns `undefined` when the chat is unassigned or its
  agent has not reached this device yet.
- Agents and chats are stored under both LID and PN addresses when possible;
  the most recently written entry wins.
- Updates arrive as events:

```js
sock.ev.on('agent.update', agent => {})
sock.ev.on('chat-assignment.update', ({ jid, agentId }) => {})
```

The low-level helpers (`agentIdOf`, `chatJid`, `describeAgent`,
`applyAssignments`, ...) are exported from `llamabaileys` through
`lib/Utils/chat-assignment.js`.
