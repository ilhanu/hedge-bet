# Button

Buttons start an action. Use **primary** (hedge green) once per view, only for the step the screen is for: "Review hedged position", "Approve in wallet". Other buttons use **secondary**. Use **quiet** for low-weight links such as "Details". Use **danger** only for the emergency perp-only exit, which leaves the hedge behind.

## Props
- `variant`: `'primary' | 'secondary' | 'quiet' | 'danger'`. Default: `secondary`.
- `size`: `'md' | 'sm'`. Use `sm` inside cards, notices and table rows.
- `icon`: an `Icon` name, shown before the label.
- `disabledReason`: a string. It disables the button and shows the reason under it, linked with `aria-describedby`.
- `block`: makes the button full width, for the ticket's submit button on mobile.
- Other props are passed to the `<button>` element (`onClick`, `aria-*`).

## Rules
- Start the label with a verb and use sentence case. Name what will happen: "Approve in wallet" for signing a transaction and "Sign in with wallet" for a sign-in message. Don't use one label for both.
- Never disable a button without a reason. Pass `disabledReason` with one safe next action, such as "Quote expired. Get a new quote to continue."
- After an unknown submission, the recovery button is "Check status", never "Try again".
