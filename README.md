# Avtosalon 2 Qurilishi Mini App

Telegram Mini App forms for the Avtosalon 2 Qurilishi bot. Static page, no server.
Opened from the bot's buttons (or the menu button "Формы"); sends the form to the bot, which applies all rules.

Forms (labels in Uzbek Cyrillic): contract (Янги шартнома), act, expense, daily report,
material delivery, supplier payment. Payment supplier and unit are dropdowns. Every form has a remarks box.

Setup: the Mini App must be served over HTTPS and its URL set as APP_URL in the bot environment.
On start the bot sets the menu button to open the app. Telegram opens a Mini App only on a tap,
so /start also sends the form buttons. Buttons are colored with the Bot API 9.4 `style` field
(blue = primary, green = success, red = danger).

Tests: `node --test *.test.mjs` (Node 22.13 or newer).

Projects (first page): 2 avtosalon qurilishi, CKD qurilishi, Nanay Project, Charger Stations.
Each project has its own colour and emoji, and its own home tiles. Every form is tagged with its project,
and a form cannot use a contract of another project. Only 2 avtosalon qurilishi opens without a code.
Set the other three codes in the bot environment: PROJECT_CODES="ckd:1234,nanay:5678,charger:9012" (4 digits each).

Staff salary: the "Ходимлар маоши" tile (accountant and admin) records a salary with the staff name and month in the text.
Expenses: "Бошқа харажатлар" plus three tiles for electricity, water and internet. Their category is written in front of the description.
