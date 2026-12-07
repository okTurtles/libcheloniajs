# Server messages

Besides relaying messages between users, a Chelonia server (`chel serve`)
can send a user messages of its own, for example a warning that the user's
credits are about to run out. Your app shows them, both in the app and as a
native push notification.

They come over pubsub, and over web push if the app stored a web push
subscription, even when a websocket is open, so the user is more likely to see
them. A user with no open websocket gets the pubsub
one the next time the app connects, about 2 seconds after it subscribes to its
identity contract.

## What they look like

The server has no key to encrypt them with, so they are plain JSON (protected
only by TLS):

```json
{ "type": "server_message", "data": { "code": 1000 } }
```

`data` is a `ServerMessage`: either a `code`, which your app shows in the
user's language, or a `text` the server's admin wrote:

```json
{ "type": "server_message", "data": { "text": "The server will be down for maintenance on Saturday from 2 to 4 PM UTC." } }
```

The text is in the admin's language, so translate it in the app if you can.
Show it as plain text, never as HTML.

| Code | `SERVER_MESSAGE_CODE` | Meaning |
|---|---|---|
| `1000` | `RUNNING_OUT_OF_CREDITS` | "You are running out of credits and if you do not refill soon, your data is at risk of deletion." |

More codes may come later, so handle one your app doesn't know, for example
with a general notice.

## Telling the server who the user is

The server only sends a user's messages to that user's own devices. To know
them, it needs the user's identity contract ID: each SUB to the identity
contract carries a shelter authorization for it, which the server checks. Turn
that on when the user logs in, and when a logged-in session is restored:

```js
sbp('chelonia/pubsub/setIdentity', identityContractID)
```

It can be called before or after retaining the identity contract. If the
contract is already subscribed, its SUB is sent again with the authorization.
From then on, every SUB to it has one, also after reconnecting. It needs the
contract's `#sak` key, like `chelonia/shelterAuthorizationHeader`; without it,
the SUB goes without an authorization and a warning is logged.

`chelonia/reset` (logging out) stops it, and so does
`sbp('chelonia/pubsub/setIdentity', null)`. These only stop the
authorizations: the server forgets the identity when the client unsubscribes
from the identity contract, which `chelonia/reset` does. That also clears it
from the web push subscription stored on that connection.

This tells the server which identity contract a device belongs to, which it
didn't know before.

## Showing them in the app

The pubsub client emits `PUBSUB_SERVER_MESSAGE` for each one:

```js
import { PUBSUB_SERVER_MESSAGE, SERVER_MESSAGE_CODE } from '@chelonia/lib/pubsub'

sbp('okTurtles.events/on', PUBSUB_SERVER_MESSAGE, (client, message) => {
  if ('text' in message) {
    showNotice(message.text)
  } else if (message.code === SERVER_MESSAGE_CODE.RUNNING_OUT_OF_CREDITS) {
    showNotice(L('You are running out of credits and if you do not refill soon, your data is at risk of deletion.'))
  } else {
    showNotice(L('You have a new message from the server.'))
  }
})
```

A malformed one is logged and dropped.

## Showing them as push notifications

Over web push, the same JSON arrives in your service worker's `push` event.
Check it with `isServerMessage` before using it:

```js
import { isServerMessage, NOTIFICATION_TYPE } from '@chelonia/lib/pubsub'

self.addEventListener('push', (event) => {
  const data = event.data?.json()
  if (data?.type === NOTIFICATION_TYPE.SERVER_MESSAGE && isServerMessage(data.data)) {
    event.waitUntil(self.registration.showNotification(titleFor(data.data), {
      body: bodyFor(data.data)
    }))
  }
})
```

When a websocket is open too, the user may see the same message both ways.
That is on purpose.
