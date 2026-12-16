package com.ayaetyao

import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.webkit.JavascriptInterface
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.ComponentActivity
import androidx.webkit.WebViewAssetLoader
import com.android.billingclient.api.AcknowledgePurchaseParams
import com.android.billingclient.api.BillingClient
import com.android.billingclient.api.BillingClientStateListener
import com.android.billingclient.api.BillingFlowParams
import com.android.billingclient.api.BillingResult
import com.android.billingclient.api.PendingPurchasesParams
import com.android.billingclient.api.ProductDetails
import com.android.billingclient.api.Purchase
import com.android.billingclient.api.PurchasesUpdatedListener
import com.android.billingclient.api.QueryProductDetailsParams
import com.android.billingclient.api.QueryPurchasesParams
import org.json.JSONArray
import org.json.JSONObject

class MainActivity : ComponentActivity(), PurchasesUpdatedListener {

    companion object {
        // Ces identifiants doivent être EXACTEMENT ceux créés dans la Play Console
        // (Monétiser > Produits > Produits sur l'appli).
        private val PRODUCT_IDS = listOf(
            "pack_petite_section_",
            "pack_moyenne_section_",
            "pack_grande_section_"
        )
    }

    private lateinit var webView: WebView
    private lateinit var billingClient: BillingClient
    private val mainHandler = Handler(Looper.getMainLooper())

    private val owned = mutableSetOf<String>()
    private val prices = mutableMapOf<String, String>()
    private val productDetails = mutableMapOf<String, ProductDetails>()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        WebView.setWebContentsDebuggingEnabled(true)

        webView = WebView(this)
        setContentView(webView)

        val assetLoader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()

        webView.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(
                view: WebView,
                request: WebResourceRequest
            ) = assetLoader.shouldInterceptRequest(request.url)

            override fun onPageFinished(view: WebView?, url: String?) {
                pushState(null)
            }
        }

        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
        }

        // Pont JavaScript -> Android : window.AndroidBilling.buy(...) / .refresh()
        webView.addJavascriptInterface(BillingBridge(), "AndroidBilling")

        setupBilling()

        webView.loadUrl("https://appassets.androidplatform.net/assets/index.html")
    }

    // ---------------------------------------------------------------- Billing

    private fun setupBilling() {
        billingClient = BillingClient.newBuilder(this)
            .setListener(this)
            .enablePendingPurchases(
                PendingPurchasesParams.newBuilder().enableOneTimeProducts().build()
            )
            .enableAutoServiceReconnection()
            .build()

        billingClient.startConnection(object : BillingClientStateListener {
            override fun onBillingSetupFinished(result: BillingResult) {
                if (result.responseCode == BillingClient.BillingResponseCode.OK) {
                    loadProductDetails()
                    refreshPurchases()
                } else {
                    pushState("Paiement indisponible sur cet appareil.")
                }
            }

            override fun onBillingServiceDisconnected() {
                // Reconnexion automatique (enableAutoServiceReconnection)
            }
        })
    }

    private fun loadProductDetails() {
        val products = PRODUCT_IDS.map { id ->
            QueryProductDetailsParams.Product.newBuilder()
                .setProductId(id)
                .setProductType(BillingClient.ProductType.INAPP)
                .build()
        }
        val params = QueryProductDetailsParams.newBuilder().setProductList(products).build()
        billingClient.queryProductDetailsAsync(params) { result, queryResult ->
            if (result.responseCode == BillingClient.BillingResponseCode.OK) {
                for (d in queryResult.productDetailsList) {
                    productDetails[d.productId] = d
                    d.oneTimePurchaseOfferDetails?.formattedPrice?.let { prices[d.productId] = it }
                }
                pushState(null)
            }
        }
    }

    /** Relit ce que le joueur possède réellement (appelé à chaque démarrage). */
    private fun refreshPurchases() {
        val params = QueryPurchasesParams.newBuilder()
            .setProductType(BillingClient.ProductType.INAPP)
            .build()

        billingClient.queryPurchasesAsync(params) { result, purchases ->
            if (result.responseCode == BillingClient.BillingResponseCode.OK) {
                owned.clear()

                purchases.forEach {
                    handlePurchase(it, announce = false)
                }

                // Indique que Google Play a réellement répondu
                pushState(null, purchasesChecked = true)
            } else {
                // Une erreur ne doit jamais provoquer une révocation
                pushState("Impossible de vérifier les achats Google Play.")
            }
        }
    }

    private fun launchPurchase(productId: String) {
        val details = productDetails[productId]
        if (details == null) {
            pushState("Produit introuvable. Réessaie plus tard.")
            loadProductDetails()
            return
        }
        val productParams = BillingFlowParams.ProductDetailsParams.newBuilder()
            .setProductDetails(details)
            .build()
        val flowParams = BillingFlowParams.newBuilder()
            .setProductDetailsParamsList(listOf(productParams))
            .build()
        val result = billingClient.launchBillingFlow(this, flowParams)
        if (result.responseCode != BillingClient.BillingResponseCode.OK) {
            pushState("Impossible d'ouvrir le paiement.")
        }
    }

    override fun onPurchasesUpdated(result: BillingResult, purchases: List<Purchase>?) {
        when (result.responseCode) {
            BillingClient.BillingResponseCode.OK -> {
                purchases?.forEach { handlePurchase(it, announce = true) }
                pushState(null)
            }
            BillingClient.BillingResponseCode.USER_CANCELED -> pushState(null)
            BillingClient.BillingResponseCode.ITEM_ALREADY_OWNED -> refreshPurchases()
            else -> pushState("L'achat n'a pas abouti.")
        }
    }

    private fun handlePurchase(purchase: Purchase, announce: Boolean) {
        when (purchase.purchaseState) {
            Purchase.PurchaseState.PURCHASED -> {
                // Confirmation obligatoire sous 3 jours, sinon Google rembourse l'achat.
                if (!purchase.isAcknowledged) {
                    val ackParams = AcknowledgePurchaseParams.newBuilder()
                        .setPurchaseToken(purchase.purchaseToken)
                        .build()
                    billingClient.acknowledgePurchase(ackParams) { /* résultat ignoré */ }
                }
                owned.addAll(purchase.products)
                if (announce) pushState("Section débloquée, bravo !")
            }
            Purchase.PurchaseState.PENDING ->
                if (announce) pushState("Paiement en attente de validation.")
            else -> {}
        }
    }

    // ------------------------------------------------------- Android -> page web

    private fun pushState(
        message: String?,
        purchasesChecked: Boolean = false
    ) {
        val json = JSONObject().apply {
            put("owned", JSONArray(owned.toList()))
            put("prices", JSONObject(prices.toMap()))
            put("purchasesChecked", purchasesChecked)

            if (message != null) put("message", message)
        }

        val js = "window.onBillingState && window.onBillingState($json);"

        mainHandler.post {
            webView.evaluateJavascript(js, null)
        }
    }

    // -------------------------------------------------------- page web -> Android

    inner class BillingBridge {
        @JavascriptInterface
        fun buy(productId: String) {
            if (productId !in PRODUCT_IDS) return
            mainHandler.post { launchPurchase(productId) }
        }

        @JavascriptInterface
        fun refresh() {
            mainHandler.post {
                if (billingClient.isReady) {
                    loadProductDetails()
                    refreshPurchases()
                } else {
                    pushState(null)
                }
            }
        }
    }

    override fun onResume() {
        super.onResume()
        // Au retour de la fenêtre de paiement, on relit les achats.
        if (::billingClient.isInitialized && billingClient.isReady) refreshPurchases()
    }

    override fun onDestroy() {
        if (::billingClient.isInitialized) billingClient.endConnection()
        super.onDestroy()
    }
}
