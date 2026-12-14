# Interactive messages

Interactive content is sent through the same `sendMessage` call, using the
`buttons`, `sections`, `templateButtons`, `nativeFlow` or `cards` keys. All of
them are built in `lib/Utils/messages.js`.

## Buttons

```js
await sock.sendMessage(jid, {
  text: 'Pick one',
  footer: 'footer text',
  buttons: [
    { text: 'Yes', id: 'yes' },
    { text: 'Open', url: 'https://example.com' }
  ]
})
```

Each button accepts:

- `text` or `buttonText` - the displayed label
- `id` / `buttonId` - a quick-reply id (falls back to a response button)
- `type` - the proto button type (defaults to `ButtonType.RESPONSE`)
- `sections` - turns the button into a native `single_select` shortcut
- `name` + `paramsJson` - a raw native flow button

A `caption` is used when there is no `text`; `footer` becomes `footerText`.
When a media key is present the media becomes the buttons header.

## Lists

```js
await sock.sendMessage(jid, {
  text: 'Choose a row',
  buttonText: 'Open list',
  title: 'Menu',
  footer: 'footer',
  sections: [
    {
      title: 'Drinks',
      rows: [{ title: 'Coffee', rowId: 'coffee', description: 'hot' }]
    }
  ]
})
```

This produces a `listMessage` with `listType: SINGLE_SELECT`.

## Hydrated templates

```js
await sock.sendMessage(jid, {
  text: 'Template body',
  footer: 'footer',
  templateButtons: [
    { text: 'Reply', id: 'reply-1' },
    { text: 'Visit', url: 'https://example.com' },
    { text: 'Call', call: '+6281234567890' }
  ]
})
```

`id` becomes a quick-reply button, `url` a URL button and `call` a call button.
A `title`/`caption` pair is used when `text` is absent. `id` sets the template id
(defaults to `template-<timestamp>`). The result is a `templateMessage` with
both `hydratedFourRowTemplate` and `hydratedTemplate`.

## Native flow

```js
await sock.sendMessage(jid, {
  text: 'Actions',
  footer: 'footer',
  nativeFlow: [
    { text: 'Quick', id: 'q1' },
    { text: 'Copy', copy: 'CODE123' },
    { text: 'Visit', url: 'https://example.com', useWebview: true },
    { text: 'Call', call: '+6281234567890' },
    { text: 'Select', sections: [{ title: 'S', rows: [{ title: 'A', rowId: 'a' }] }] }
  ]
})
```

`nativeFlow` may be the array itself or `{ buttons: [...] }`. Each button is
mapped to a WhatsApp native flow name:

| Button field | Native flow name | Parameters |
|---|---|---|
| `id` | `quick_reply` | `display_text`, `id`, `icon` |
| `copy` | `cta_copy` | `display_text`, `copy_code`, `icon` |
| `url` | `cta_url` | `display_text`, `url`, `merchant_url`, `webview_interaction`, `icon` |
| `call` | `cta_call` | `display_text`, `phone_number`, `icon` |
| `sections` | `single_select` | `title`, `sections`, `icon` |

`icon` is upper-cased. Additional native-flow extras:

- `offerText`, `offerUrl`, `offerCode`, `offerExpiration` add a
  `limited_time_offer` object to `messageParamsJson`.
- `optionText`, `optionTitle` add a `bottom_sheet` object.

The interactive message can also carry `title`, `subtitle`, `thumbnail`,
`audioFooter` (an audio message as the footer), `footer`, and for shop
messages `bizJid` + `id` or `shopSurface` + `id`.

## Carousel

```js
await sock.sendMessage(jid, {
  text: 'Cards',
  footer: 'footer',
  cards: [
    {
      image: { url: './a.jpg' },
      title: 'Card A',
      caption: 'first',
      nativeFlow: [{ text: 'Open', id: 'a' }]
    },
    {
      product: { title: 'Shirt', priceAmount1000: 1000 },
      businessOwnerJid: '123@s.whatsapp.net',
      text: 'second',
      nativeFlow: [{ text: 'Buy', id: 'b' }]
    }
  ]
})
```

Each card header must be an image, video or product. Cards accept `text` or
`caption` + `title`/`subtitle`, `thumbnail`, `audioFooter`, `footer`, and their
own `nativeFlow` buttons.

## Turning an interactive message into a template

```js
await sock.sendMessage(jid, {
  text: 'hi',
  nativeFlow: [{ text: 'ok', id: 'ok' }],
  interactiveAsTemplate: true
})
```

This wraps the built `interactiveMessage` into
`templateMessage.interactiveMessageTemplate`. It throws if the content did not
produce an `interactiveMessage`.

## Reading the user's choice

Use `getInteractiveResponse` on a message from `messages.upsert` (or on its
`message` content):

```js
import { getInteractiveResponse } from 'llamabaileys'

sock.ev.on('messages.upsert', ({ messages }) => {
  for (const msg of messages) {
    const response = getInteractiveResponse(msg)
    if (!response) continue
    switch (response.type) {
      case 'buttons':
        // { type, id, text, quotedId?, quotedParticipant? }
        break
      case 'list':
        // { type, id, title, description?, quotedId?, quotedParticipant? }
        break
      case 'template':
        // { type, id, text, index, carouselCardIndex?, quotedId?, quotedParticipant? }
        break
      case 'native_flow':
        // { type, name, version, paramsJson, params, id, text, quotedId?, quotedParticipant? }
        break
    }
  }
})
```

The helper looks through `ephemeralMessage`, view-once wrappers, document with
caption and `deviceSentMessage` (up to 5 levels). It returns `undefined` for
anything that is not an interactive reply. For `native_flow` replies it parses
`paramsJson` when it is valid JSON and exposes the button id as `id` when
`params.id` is a string.

## Notes and limits

- A `<biz>` node is attached automatically to button, list, template and native
  flow messages (`shouldIncludeBizBinaryNode`). Legacy buttons and lists carry
  the hosted-business form WA Web sends (`getBizNodeForMessage`): `actual_actors`,
  `host_storage`, `privacy_mode_ts` and a `<quality_control source_type="third_party">`
  child, which is what makes Android render them. A retry resend of such a
  message repeats the same node.
- Media headers must be image, video, document, product or location for
  interactive messages, and image, video or product for carousel cards.
- Interactive replies are ordinary incoming messages; there is no special
  event. Use `messages.upsert` plus `getInteractiveResponse`.
