# Setting up an Android store

Set up the main tablet, a timed offer, updates, and access from outside the store. Each part works
on its own. The design behind each step is in [architecture/android.md](../architecture/android.md)
and the [offers section](../architecture/order-lifecycle.md#offers) of the order lifecycle.

## Install the app

1. On the tablet, open
   `https://github.com/yahyashareef48/FloCafe-ys/releases/latest/download/AlBaikPOS-arm64-v8a-release.apk`.
   The link always serves the newest Android release.
2. On a Samsung tablet, turn off **Settings > Security and privacy > Auto Blocker** first. It blocks
   apps from outside the app stores.
3. Install over the existing app. **Never uninstall the old app to get past an error:** uninstalling
   deletes the store's data.
4. On first open, choose **Main tablet** on the one device that runs the store, and **Screen** on
   every other device.
5. Allow the app to run without battery restrictions when it asks.
6. In **Settings**, open **Backup & Data**, set a **Master PIN**, and create a backup.

## Set up a happy hour

This example gives every item above 100 a price of 100, from 1 PM to 6 PM every day.

1. In **Settings > Store Details**, check the **Timezone**. Offer hours follow it.
2. In **Settings > Discounts**, switch on **Turn on offers**. Offers are off by
   default.
3. Open **Offers** and tap **New offer**.
4. Enter an **Offer name** and choose the type **Item discount**.
5. Under **How it applies**, choose **Automatic**.
6. Under **Items**, keep **All items**, or pick categories or products. Use **Exclude** for items
   that stay at their normal price.
7. Choose **Fixed price** and enter `100`.
8. Under **When**, choose **Add time**, select every day, and set 1:00 PM to 6:00 PM.
9. Save. The offer shows **Live now** during its hours and **Scheduled** outside them.

What to expect:

- A fixed price never raises a price. Items at 100 or below keep their own price.
- An item keeps the price of the moment it was added. An item added at 5:55 PM keeps the offer when
  the bill is paid at 6:05 PM.
- Delivery app orders keep the normal price unless **Include delivery app orders** is on.
- **Pause** stops an offer for new orders without deleting it.

The other offer types are Buy X get Y, Multi-buy, Order discount, Free item, Waive a charge, Combo
deal, and Extra cashback. Each can apply automatically, by staff choice, or with a coupon code.

## Update the app

1. Finish or cancel open orders and close the shift. Installing is refused until both are done.
2. Open **Settings > Software Updates** and tap **Check for Updates**.
3. When the download finishes, tap **Install update** and enter the Master PIN.
4. If Android asks, allow installs from Al Baik POS.
5. Reopen the app and check the version on the same page. Orders and settings are kept.

If a Samsung tablet shows "The install was cancelled" and nobody cancelled it, Auto Blocker stopped
the install. Turn it off, then tap **Install update** again. The app cannot turn it off itself. While
it is off, install other apps only from the Play Store.

## Reach the POS from outside the store

A private VPN app connects outside devices to the main tablet without opening the store's router to
the internet. These steps use [Tailscale](https://tailscale.com/docs). Devices inside the store do
not need it.

Never use router port forwarding or a public link such as Tailscale Funnel. The POS servers have no
encryption of their own, and either one puts the login page on the public internet.

### Main tablet

1. Install Tailscale from the Play Store, sign in, and accept the VPN request.
2. In Android's **Settings > Connections > More connection settings > VPN**, tap the gear next to
   Tailscale. Turn on **Always-on VPN**. Leave **Block connections without VPN** off, or the tablet
   loses its connections whenever Tailscale stops.
3. In **Settings > Apps**, set the battery use of Tailscale and Al Baik POS to **Unrestricted**.
4. Open `https://login.tailscale.com/admin/machines` with the same account. In the tablet's **...**
   menu, choose **Disable key expiry**. Otherwise the tablet is signed out when its key expires.
5. In Al Baik POS, open **Settings > POS Workflow > Add a Billing Terminal** and tap **Load POS
   Info**. The address under **VPN / Mesh Network** starts with `100.`. The steps below write it as
   `100.x.x.x`.

### Outside device

Sign in to Tailscale with the main tablet's account, or have the tablet
[shared with your own account](#give-another-person-access). Tailscale must show **Connected**.

| Device | How to open the POS |
| --- | --- |
| Android with Al Baik POS | Choose **Screen**, then what it shows. Type `100.x.x.x` and tap **Connect**. |
| iPhone, laptop, or any browser | Open `http://100.x.x.x:3001`, including the `http://` part. |

Use the number, not the tablet's Tailscale name. The POS refuses sign-in through the name.

To test it, turn Wi-Fi off on the outside device so that it uses mobile data, then open the POS.

### Give another person access

Share the main tablet instead of sharing your Tailscale account. The other person uses their own
account and reaches only that tablet.

1. On the machines page, open the tablet's **...** menu, choose **Share**, and copy an invite link.
   Leave the reusable option off, so the link works once.
2. Send the link privately. Anyone who has it can accept it.
3. The person signs in to Tailscale with their own account, accepts the link, and connects.
4. They open the POS as in [Outside device](#outside-device), with the address their Tailscale app
   shows for the tablet. Tailscale can give a shared device
   [a different address](https://tailscale.com/docs/features/sharing).
5. In **Staff**, give each person their own login and role. Orders and changes are recorded against
   the login that made them.

When someone leaves, revoke their share on the machines page and deactivate their login in **Staff**.

### What keeps it working

The address stays the same while the tablet stays signed in. It can change if the tablet is reset or
removed from Tailscale and added again. Port `3001` is fixed.

Access from outside stops while the main tablet is off, Al Baik POS is closed, or the store's
internet is down. Devices on the store's Wi-Fi keep working without internet. Keep the Google or
other account that owns the tailnet recoverable: losing it means setting up access again.

## Troubleshooting

| Problem | Check |
| --- | --- |
| Tailscale shows **Not Connected** | Tap **Connect** and allow the VPN. Turn off any other VPN app, since a phone runs one at a time. |
| The tablet is missing from the Tailscale list | The two devices use different accounts. Share the tablet, or sign in with the same account. |
| The tablet is listed but the POS does not open | Al Baik POS must be open on the tablet. Type `http://` and the port in a browser. |
| The page opens but sign-in is refused | Use the `100.x.x.x` address, not the Tailscale name. |
| An offer does not apply | Check that offers are turned on, the offer shows **Live now**, and the timezone is right. |
| **Install update** is refused | Close the shift and finish open orders. |
