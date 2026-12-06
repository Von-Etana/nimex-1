# GIGL Logistics Integration

The app now exposes GIGL delivery pricing and waybill tracking through Firebase Functions.
Credentials never enter the web or mobile bundles.

## Production setup

Set the GIGL account credentials in Firebase Secret Manager from the Functions directory:

```powershell
firebase functions:secrets:set GIGL_EMAIL
firebase functions:secrets:set GIGL_PASSWORD
```

The production base URL is `https://thirdpartynode.theagilitysystems.com`. The supplied test account uses `https://dev-thirdpartynode.theagilitysystems.com`; set `GIGL_BASE_URL` to that host for test deployments and switch it back to production after receiving production credentials.

Deploy the Functions after setting the secrets:

```powershell
firebase deploy --only functions
```

## Supported operations

- `getGiglPrice`: calls GIGL `/price/v3` with sender/receiver locations and shipment items.
- `createGiglDropoff`: calls GIGL `/create/dropOff` after pricing, returning the provider response/waybill.
- `trackGiglShipment`: calls GIGL `/track/mobileShipment` with a waybill.

Both callable Functions require a signed-in Firebase user. The backend logs only sanitized error messages and never returns the GIGL access token.

The provider contract uses the documented drop-off capture endpoint for shipment creation. GIGL is now the default delivery provider. Set `VITE_DELIVERY_PROVIDER=terminal` only when an existing Terminal shipment must be created explicitly.
