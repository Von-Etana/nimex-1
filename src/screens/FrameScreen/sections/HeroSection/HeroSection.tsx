import {
  BabyIcon,
  BookOpenIcon,
  CarIcon,
  DumbbellIcon,
  FlaskConicalIcon,
  Flower2Icon,
  HouseIcon,
  PackageIcon,
  SearchIcon,
  ShirtIcon,
  TvIcon,
  UtensilsIcon,
  ArrowRight,
  Sparkles,
  MapPin,
  TrendingUp,
} from "lucide-react";
import React, { useState } from "react";
import { useNavigate } from "react-router-dom";
import { Badge } from "../../../../components/ui/badge";
import { Button } from "../../../../components/ui/button";
import { Card, CardContent } from "../../../../components/ui/card";
import { ProductGrid } from "./ProductGrid";
import { FirestoreService } from "../../../../services/firestore.service";
import { COLLECTIONS } from "../../../../lib/collections";
import { LocationPicker } from "../../../../components/maps/LocationPicker";
import { Loader2 } from "lucide-react";
import { calculateDistance, formatDistance } from "../../../../lib/utils";
import { DEFAULT_LOCATION_LABEL } from "../../../../lib/locationDefaults";
const categories = [
  { icon: TvIcon, title: "Electronics", id: "electronics", color: "bg-blue-500" },
  { icon: ShirtIcon, title: "Fashion", id: "fashion", color: "bg-pink-500" },
  { icon: HouseIcon, title: "Home & Office", id: "home-office", color: "bg-amber-500" },
  { icon: UtensilsIcon, title: "Groceries", id: "food-beverages", color: "bg-green-500" },
  { icon: BookOpenIcon, title: "Books", id: "books-media", color: "bg-purple-500" },
  { icon: Flower2Icon, title: "Health & Beauty", id: "health-beauty", color: "bg-rose-500" },
  { icon: CarIcon, title: "Automotive", id: "automobiles", color: "bg-slate-600" },
  { icon: DumbbellIcon, title: "Sports", id: "sports-outdoors", color: "bg-orange-500" },
  { icon: BabyIcon, title: "Baby & Kids", id: "toys-games", color: "bg-cyan-500" },
  { icon: FlaskConicalIcon, title: "Chemicals", id: "other", color: "bg-indigo-500" },
];

const stats = [
  { value: "50K+", label: "Products" },
  { value: "10K+", label: "Vendors" },
  { value: "100K+", label: "Customers" },
  { value: "₦500M+", label: "Transactions" },
];

export const HeroSection = (): JSX.Element => {
  const navigate = useNavigate();
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState("");
  const [location, setLocation] = useState("");
  const [userLocationCoords, setUserLocationCoords] = useState<{ lat: number; lng: number } | null>(null);
  const [selectedCategory, setSelectedCategory] = useState("All Categories");

  const [rawVendors, setRawVendors] = useState<any[]>([]); // Store raw vendor data
  const [nearbyVendors, setNearbyVendors] = useState<any[]>([]);
  const [freshRecommendations, setFreshRecommendations] = useState<any[]>([]);
  const [topVendorsList, setTopVendorsList] = useState<any[]>([]);
  const [electronics, setElectronics] = useState<any[]>([]);
  const [fashion, setFashion] = useState<any[]>([]);
  const [homeOffice, setHomeOffice] = useState<any[]>([]);
  const [groceries, setGroceries] = useState<any[]>([]);

  React.useEffect(() => {
    fetchHomeData();
  }, []);

  // Filter nearby vendors whenever user location or vendors list changes
  React.useEffect(() => {
    if (userLocationCoords && rawVendors.length > 0) {
      const vendorsWithDist = rawVendors.map(v => {
        const vLat = v.businessLat || v.location?.lat;
        const vLng = v.businessLng || v.location?.lng;

        let dist = Infinity;
        if (vLat && vLng) {
          dist = calculateDistance(userLocationCoords.lat, userLocationCoords.lng, vLat, vLng);
        }
        return { ...v, _distance: dist };
      });

      // Filter: < 50km
      const nearby = vendorsWithDist
        .filter(v => v._distance < 50000)
        .sort((a, b) => a._distance - b._distance)
        .slice(0, 6);

      if (nearby.length > 0) {
        setNearbyVendors(mapVendors(nearby).map((v, i) => ({
          ...v,
          badge: { text: formatDistance(nearby[i]._distance), variant: "blue" as const } // Overwrite badge with distance
        })));
      } else {
        // Fallback: Ensure vendors are ALWAYS displayed in vendors section even if > 50km
        setNearbyVendors(mapVendors(rawVendors.slice(0, 6)));
      }
    } else if (rawVendors.length > 0) {
      // Fallback: Always display available vendors when GPS coords are unpopulated
      setNearbyVendors(mapVendors(rawVendors.slice(0, 6)));
    } else {
      setNearbyVendors([]);
    }
  }, [userLocationCoords, rawVendors]);

  const fetchHomeData = async () => {
    try {
      setLoading(true);

      // Fetch products and filter client-side to avoid composite index requirement
      const allProducts = await FirestoreService.getDocuments<any>(COLLECTIONS.PRODUCTS, {
        orderByField: 'created_at',
        orderByDirection: 'desc',
        limitCount: 100  // Fetch more to filter from
      });

      console.log('DEBUG HeroSection: All products fetched:', allProducts?.length);

      // Filter for active products: is_active=true OR status='active'
      const activeProducts = (allProducts || []).filter(p =>
        p.is_active === true || p.status === 'active'
      );

      console.log('DEBUG HeroSection: Active products after filter:', activeProducts.length);

      // Fresh recommendations (newest active products)
      setFreshRecommendations(mapProducts(activeProducts.slice(0, 6)));

      // Fetch vendors
      const allVendors = await FirestoreService.getDocuments<any>(COLLECTIONS.VENDORS, {
        limitCount: 50
      });

      const activeVendors = (allVendors || []).filter(v => v.is_active === true);
      setRawVendors(activeVendors); // Store for location filtering
      setTopVendorsList(mapVendors(activeVendors.slice(0, 6)));

      // Filter products by category
      // Note: We check both category_id (database ID) and category (legacy/fallback string)
      const filterByCategory = (id: string) => {
        return activeProducts.filter(p => {
          const catId = p.category_id || '';
          const catName = p.category || '';
          return catId.toLowerCase() === id.toLowerCase() ||
            catId.toLowerCase().includes(id.toLowerCase()) ||
            catName.toLowerCase().includes(id.toLowerCase());
        }).slice(0, 6);
      };

      setElectronics(mapProducts(filterByCategory('electronics')));
      setFashion(mapProducts(filterByCategory('fashion')));
      // Try both possible IDs for Home & Garden/Office
      const homeProducts = [
        ...filterByCategory('home-office'),
        ...filterByCategory('home-garden')
      ].slice(0, 6);
      setHomeOffice(mapProducts(homeProducts));

      // Try both possible IDs for Groceries/Food
      const foodProducts = [
        ...filterByCategory('food-beverages'),
        ...filterByCategory('groceries')
      ].slice(0, 6);
      setGroceries(mapProducts(foodProducts));

    } catch (error) {
      console.error("Error fetching home data:", error);
    } finally {
      setLoading(false);
    }
  };

  const mapProducts = (products: any[]) => {
    return products.map(p => {
      // Handle image array or string
      const image = Array.isArray(p.images) && p.images.length > 0
        ? p.images[0]
        : (p.image_url || "/image.png");

      return {
        id: p.id,
        image: image,
        title: p.name || p.title || 'Untitled Product',
        price: `₦ ${(p.price || 0).toLocaleString()}`,
        vendor: "Vendor", // We could look up vendor name if needed, but 'Vendor' is fine for now on grid
        vendorImage: "/image-1.png",
        location: DEFAULT_LOCATION_LABEL,
        views: (p.views_count || 0).toString(),
        rating: p.rating || 4.5,
        verified: true,
        badge: { text: "New", variant: "green" as const }
      };
    });
  };

  const mapVendors = (vendors: any[]) => {
    return vendors.map(v => ({
      id: v.id,
      image: v.avatar_url || v.logo_url || "/image-1.png",
      title: v.business_name || 'Vendor',
      price: "100+ Products",
      vendor: v.business_name || 'Vendor',
      vendorImage: v.avatar_url || v.logo_url || "/image-1.png",
      location: v.market_location || v.business_address || DEFAULT_LOCATION_LABEL,
      views: "1k",
      rating: v.rating || 5,
      verified: v.verification_status === 'verified',
      badge: { text: "Top Rated", variant: "yellow" as const }
    }));
  };

  const handleSearch = (e: React.FormEvent) => {
    e.preventDefault();
    const params = new URLSearchParams();
    if (searchQuery) params.set('q', searchQuery);
    if (location) params.set('location', location);
    if (selectedCategory !== 'All Categories') params.set('category', selectedCategory);
    navigate(`/search?${params.toString()}`);
  };

  return (
    <section className="flex flex-col w-full bg-neutral-50 overflow-x-hidden">
      {/* Hero Banner (Full Screen Background Layout) */}
      <div className="relative w-full min-h-[85vh] flex items-center justify-center overflow-hidden">
        {/* Background Image with Overlay */}
        <div className="absolute inset-0 z-0">
          <img 
            src="/hero_shopping.jpg" 
            alt="Vibrant Nigerian Marketplace" 
            className="w-full h-full object-cover"
          />
          <div className="absolute inset-0 bg-neutral-900/60 backdrop-brightness-75"></div>
        </div>

        <div className="relative z-10 max-w-5xl mx-auto px-4 md:px-6 py-20 text-center flex flex-col items-center justify-center w-full">
          
          {/* Badge */}
          <div className="inline-flex items-center gap-2 bg-white/10 backdrop-blur-md rounded-full px-5 py-2 mb-8 border border-white/20">
            <Sparkles className="w-4 h-4 text-primary-400" />
            <span className="font-sans text-sm font-medium text-white">Nigeria's #1 Marketplace</span>
          </div>

          {/* Headline */}
          <h1 className="font-heading font-bold text-4xl md:text-5xl lg:text-7xl text-white leading-tight mb-6 animate-slide-up-fade drop-shadow-lg">
            Discover & Shop from <br className="hidden md:block"/> <span className="text-primary-400">Local Vendors</span>
          </h1>

          {/* Subheadline */}
          <p className="font-sans text-lg md:text-xl text-white/90 mb-10 max-w-2xl mx-auto animate-slide-up-fade stagger-2 drop-shadow-md">
            Connect with trusted vendors, find authentic products, and enjoy seamless shopping with secure payments.
          </p>

          {/* Search Bar */}
          <form onSubmit={handleSearch} className="animate-slide-up-fade stagger-3 w-full max-w-4xl">
            <div className="bg-white rounded-2xl md:rounded-full shadow-2xl p-2 flex flex-col md:flex-row items-stretch gap-2">
              {/* Search Input */}
              <div className="flex items-center gap-3 flex-1 px-4 py-3 border-b md:border-b-0 md:border-r border-neutral-100">
                <SearchIcon className="w-5 h-5 text-neutral-400 flex-shrink-0" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search products..."
                  className="w-full font-sans text-sm md:text-base text-neutral-900 placeholder-neutral-400 outline-none bg-transparent"
                />
              </div>

              {/* Location Input */}
              <div className="flex items-center gap-3 flex-1 px-4 py-3 border-b md:border-b-0 md:border-r border-neutral-100">
                <LocationPicker
                  variant="search"
                  placeholder="Detecting location..."
                  autoDetect={true}
                  initialLocation={location ? { address: location, lat: userLocationCoords?.lat || 0, lng: userLocationCoords?.lng || 0 } : undefined}
                  onLocationSelect={(loc) => {
                    setLocation(loc.address);
                    if (loc.lat && loc.lng) {
                      setUserLocationCoords({ lat: loc.lat, lng: loc.lng });
                    }
                  }}
                  className="w-full"
                />
              </div>

              {/* Category Dropdown */}
              <div className="flex items-center gap-3 flex-1 px-4 py-3">
                <PackageIcon className="w-5 h-5 text-neutral-400 flex-shrink-0" />
                <select
                  value={selectedCategory}
                  onChange={(e) => setSelectedCategory(e.target.value)}
                  className="w-full font-sans text-sm md:text-base text-neutral-900 outline-none bg-transparent cursor-pointer"
                >
                  <option value="All Categories">All Categories</option>
                  {categories.map((cat) => (
                    <option key={cat.id} value={cat.id}>{cat.title}</option>
                  ))}
                </select>
              </div>

              {/* Search Button (Zero Gradients) */}
              <Button type="submit" className="h-12 md:h-auto px-8 bg-primary-900 hover:bg-black text-white font-bold rounded-xl md:rounded-full text-base shadow-md transition-colors duration-200">
                Search
              </Button>
            </div>
          </form>

          {/* Quick Links */}
          <div className="flex flex-wrap items-center justify-center gap-3 mt-8 animate-slide-up-fade stagger-4">
            <span className="font-sans text-sm text-white/80">Popular:</span>
            {['electronics', 'fashion', 'food-beverages', 'home-office'].map((id) => (
              <button
                key={id}
                onClick={() => navigate(`/products?category=${id}`)}
                className="px-4 py-1.5 bg-white/10 backdrop-blur-sm border border-white/20 rounded-full font-sans text-xs font-medium text-white hover:bg-white/20 transition-colors"
              >
                {categories.find(c => c.id === id)?.title || id}
              </button>
            ))}
          </div>
          
          {/* Become a Vendor CTA (Green Theme Button) */}
          <div className="mt-12 animate-slide-up-fade stagger-5 w-full flex justify-center px-2">
            <Button onClick={() => navigate('/vendor/register')} className="max-w-full whitespace-normal h-auto bg-primary-500 hover:bg-primary-600 text-white font-bold rounded-full px-5 py-4 sm:px-8 sm:py-6 text-sm sm:text-lg shadow-xl border border-primary-400 transition-all cursor-pointer text-center">
              Want to sell your products? Become a Vendor
            </Button>
          </div>
        </div>
      </div>

      {/* Categories Section */}
      <div className="max-w-7xl mx-auto px-4 md:px-6 py-16">
        <div className="flex items-center justify-between mb-10">
          <div>
            <h2 className="font-heading font-bold text-neutral-900 text-2xl md:text-3xl">Shop by Category</h2>
            <p className="font-sans text-neutral-500 mt-1">Explore products across all categories</p>
          </div>
          <Button variant="ghost" onClick={() => navigate('/categories')} className="text-primary-600 hover:text-primary-700 font-medium hidden md:flex">
            View All Categories <ArrowRight className="w-4 h-4 ml-1" />
          </Button>
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-5 gap-4">
          {categories.map((category, index) => (
            <Card
              key={index}
              onClick={() => navigate(`/products?category=${encodeURIComponent(category.id)}`)}
              className="group cursor-pointer border border-neutral-100 shadow-sm hover:shadow-md hover:border-primary-100 transition-all duration-300 bg-white"
            >
              <CardContent className="flex flex-col items-center justify-center p-6 gap-4">
                <div className={`w-16 h-16 ${category.color} bg-opacity-10 rounded-full flex items-center justify-center group-hover:scale-110 group-hover:bg-opacity-20 transition-all duration-300`}>
                  <category.icon className={`w-8 h-8 ${category.color.replace('bg-', 'text-')}`} />
                </div>
                <h3 className="font-sans font-medium text-neutral-800 text-sm text-center group-hover:text-primary-600 transition-colors">
                  {category.title}
                </h3>
              </CardContent>
            </Card>
          ))}
        </div>
        <Button variant="outline" onClick={() => navigate('/categories')} className="w-full mt-6 text-primary-600 hover:text-primary-700 font-medium md:hidden">
            View All Categories <ArrowRight className="w-4 h-4 ml-2" />
        </Button>
      </div>

      {/* Product Sections */}
      <div className="max-w-7xl mx-auto px-4 md:px-6 pb-20">
        {loading ? (
          <div className="flex justify-center py-12"><Loader2 className="w-8 h-8 animate-spin text-primary-500" /></div>
        ) : (
          <div className="space-y-16">
            {nearbyVendors.length > 0 && <ProductGrid title="Vendors Near You" products={nearbyVendors} />}
            {freshRecommendations.length > 0 && <ProductGrid title="Fresh Recommendations" products={freshRecommendations} />}
            {topVendorsList.length > 0 && <ProductGrid title="Top Local Vendors" products={topVendorsList} />}
            {electronics.length > 0 && <ProductGrid title="Electronics & Gadgets" products={electronics} />}
            {fashion.length > 0 && <ProductGrid title="Fashion & Apparel" products={fashion} />}
            {homeOffice.length > 0 && <ProductGrid title="Home & Office" products={homeOffice} />}
            {groceries.length > 0 && <ProductGrid title="Groceries & Food" products={groceries} />}
          </div>
        )}
      </div>
    </section>
  );
};
