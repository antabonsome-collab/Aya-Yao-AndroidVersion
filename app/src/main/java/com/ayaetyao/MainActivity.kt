package com.zamse

import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.webkit.ConsoleMessage
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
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
        // Filtres Logcat : tag:ZamseBilling (paiement) et tag:ZamseWeb (page web)
        private const val TAG = "ZamseBilling"
        private const val WEB_TAG = "ZamseWeb"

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
    private var diag = "réponse pas encore reçue"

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

            override fun onReceivedError(
                view: WebView,
                request: WebResourceRequest,
                error: WebResourceError
            ) {
                Log.e(WEB_TAG, "Chargement impossible ${request.url.path} : ${error.errorCode} ${error.description}")
            }
        }

        // Recopie console.log / warn / error et les erreurs JavaScript dans Logcat
        webView.webChromeClient = object : WebChromeClient() {
            override fun onConsoleMessage(message: ConsoleMessage): Boolean {
                val text = "${message.message()} (${message.sourceId().substringAfterLast('/')}:${message.lineNumber()})"
                when (message.messageLevel()) {
                    ConsoleMessage.MessageLevel.ERROR -> Log.e(WEB_TAG, text)
                    ConsoleMessage.MessageLevel.WARNING -> Log.w(WEB_TAG, text)
                    else -> Log.d(WEB_TAG, text)
                }
                return true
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

    private fun describe(result: BillingResult) =
        "code=${result.responseCode} message=${result.debugMessage}"

    private fun setupBilling() {
        Log.d(TAG, "Connexion à Google Play Billing (package=$packageName)")
        billingClient = BillingClient.newBuilder(this)
            .setListener(this)
            .enablePendingPurchases(
                PendingPurchasesParams.newBuilder().enableOneTimeProducts().build()
            )
            .enableAutoServiceReconnection()
            .build()

        billingClient.startConnection(object : BillingClientStateListener {
            override fun onBillingSetupFinished(result: BillingResult) {
                Log.d(TAG, "Connexion terminée : ${describe(result)}")
                if (result.responseCode == BillingClient.BillingResponseCode.OK) {
                    loadProductDetails()
                    refreshPurchases()
                } else {
                    Log.e(TAG, "Paiement indisponible : ${describe(result)}")
                    pushState("Paiement indisponible sur cet appareil.")
                }
            }

            override fun onBillingServiceDisconnected() {
                Log.w(TAG, "Service Google Play déconnecté")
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
        Log.d(TAG, "Demande des produits : $PRODUCT_IDS")
        billingClient.queryProductDetailsAsync(params) { result, queryResult ->
            mainHandler.post {
                if (result.responseCode == BillingClient.BillingResponseCode.OK) {
                    // On repart de zéro pour ne jamais garder un ancien prix
                    productDetails.clear()
                    prices.clear()
                    for (d in queryResult.productDetailsList) {
                        productDetails[d.productId] = d
                        val price = d.oneTimePurchaseOfferDetails?.formattedPrice
                        if (price != null) {
                            prices[d.productId] = price
                            Log.d(TAG, "Produit reçu : ${d.productId} prix=$price")
                        } else {
                            Log.w(TAG, "Produit sans option d'achat : ${d.productId}")
                        }
                    }
                    queryResult.unfetchedProductList.forEach {
                        Log.e(TAG, "Produit NON reçu : ${it.productId} statut=${it.statusCode}")
                    }
                    diag = "reçus=${queryResult.productDetailsList.size} " +
                            queryResult.unfetchedProductList.joinToString { "${it.productId}:${it.statusCode}" }
                    pushState(null)
                } else {
                    diag = "erreur ${result.responseCode} ${result.debugMessage}"
                    Log.e(TAG, "Échec de la demande des produits : ${describe(result)}")
                }
                Log.d(TAG, "Bilan produits : $diag")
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
                Log.d(TAG, "Achats trouvés : ${purchases.map { it.products }}")
                owned.clear()

                purchases.forEach {
                    handlePurchase(it, announce = false)
                }

                // Indique que Google Play a réellement répondu
                pushState(null, purchasesChecked = true)
            } else {
                Log.e(TAG, "Échec de lecture des achats : ${describe(result)}")
                // Une erreur ne doit jamais provoquer une révocation
                pushState("Impossible de vérifier les achats Google Play.")
            }
        }
    }

    private fun launchPurchase(productId: String) {
        Log.d(TAG, "Achat demandé : $productId")
        val details = productDetails[productId]
        if (details == null) {
            Log.e(TAG, "Achat impossible, produit non chargé : $productId ($diag)")
            pushState("Produit introuvable ($diag)")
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
        Log.d(TAG, "Ouverture du paiement : ${describe(result)}")
        if (result.responseCode != BillingClient.BillingResponseCode.OK) {
            Log.e(TAG, "Le paiement ne s'ouvre pas : ${describe(result)}")
            pushState("Impossible d'ouvrir le paiement.")
        }
    }

    override fun onPurchasesUpdated(result: BillingResult, purchases: List<Purchase>?) {
        Log.d(TAG, "Retour d'achat : ${describe(result)}")
        when (result.responseCode) {
            BillingClient.BillingResponseCode.OK -> {
                purchases?.forEach { handlePurchase(it, announce = true) }
                pushState(null)
            }
            BillingClient.BillingResponseCode.USER_CANCELED -> pushState(null)
            BillingClient.BillingResponseCode.ITEM_ALREADY_OWNED -> refreshPurchases()
            else -> {
                Log.e(TAG, "Achat échoué : ${describe(result)}")
                pushState("L'achat n'a pas abouti.")
            }
        }
    }

    private fun handlePurchase(purchase: Purchase, announce: Boolean) {
        Log.d(TAG, "Achat ${purchase.products} état=${purchase.purchaseState} confirmé=${purchase.isAcknowledged}")
        when (purchase.purchaseState) {
            Purchase.PurchaseState.PURCHASED -> {
                // Confirmation obligatoire sous 3 jours, sinon Google rembourse l'achat.
                if (!purchase.isAcknowledged) {
                    val ackParams = AcknowledgePurchaseParams.newBuilder()
                        .setPurchaseToken(purchase.purchaseToken)
                        .build()
                    billingClient.acknowledgePurchase(ackParams) { ackResult ->
                        if (ackResult.responseCode == BillingClient.BillingResponseCode.OK) {
                            Log.d(TAG, "Achat confirmé : ${purchase.products}")
                        } else {
                            Log.e(TAG, "Échec de confirmation : ${describe(ackResult)}")
                        }
                    }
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
            if (productId !in PRODUCT_IDS) {
                Log.e(TAG, "Identifiant inconnu envoyé par la page : $productId")
                return
            }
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
