# Avtosalon Mini App

Telegram Mini App form for the Avtosalon bot: New act and New expense.
Static page, no server. Opened from the bot's buttons; sends the form to the bot.

Material and payment controls (v0.5):
- Foreman: "Поставка материалов" records each delivery. The delivery note number (накладная) is required and unique per supplier. A duplicate warning (same supplier, day and amount) holds the entry until the form is sent again with "Это отдельная поставка".
- Accountant: "Оплата поставщику" records a payment and gets a receipt number (R-0001, R-0002, ...) that the supplier signs. Payments over the debt or duplicates are held back the same way.
- Analog: fill "Аналог" with the main material. Substitutes are counted under the main item in the balance.
- Balances: "Поставщики" shows received, paid and debt per supplier, and totals per material. The dashboard also shows supplier debt.
- Daily close: "Сверка дня" lists every delivery and payment of the day. Entries marked ❗ were saved after a duplicate warning. "Закрыть день" locks the day: no new deliveries or payments can be added to it.
- Tests: `node --test controls.test.mjs` (Node 22.13 or newer).
